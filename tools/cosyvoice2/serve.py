"""Serve one Mandarin CosyVoice2 voice from the Windows workstation."""

from __future__ import annotations

import argparse
import hmac
import importlib.util
import io
import json
import logging
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import IPv4Address, IPv4Network
from pathlib import Path
from threading import Lock

import numpy as np
import soundfile as sf
import torch


VOICE = "mandarin"
SAMPLE_RATE = 24_000
TAILSCALE_RANGE = IPv4Network("100.64.0.0/10")


def trim_silence(samples: np.ndarray) -> np.ndarray:
    # Keep a little room around the speech. FrameTell adds the pauses between cues.
    frame = SAMPLE_RATE // 100
    frames = samples[: len(samples) // frame * frame].reshape(-1, frame)
    if not len(frames) or not np.isfinite(samples).all():
        raise ValueError("CosyVoice2 returned no usable audio")
    rms = np.sqrt(np.mean(frames * frames, axis=1))
    active = np.flatnonzero(rms > max(0.0014, rms.max() * 0.016))
    if not len(active):
        raise ValueError("CosyVoice2 returned silence")
    start = max(0, int(active[0]) - 3) * frame
    end = min(len(samples), (int(active[-1]) + 9) * frame)
    return samples[start:end]


class CosyVoice:
    def __init__(self, root: Path):
        self.root = root
        self.model = None

    def load(self):
        # Reuse the install's model paths, text normalizer and stock reference.
        spec = importlib.util.spec_from_file_location("cosyvoice_install", self.root / "tts.py")
        if spec is None or spec.loader is None:
            raise RuntimeError("CosyVoice2 installation is missing tts.py")
        install = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(install)
        install.patch_wetext()

        from cosyvoice.cli.cosyvoice import AutoModel

        model = AutoModel(model_dir=install.DEFAULT_MODEL, fp16=True)
        if model.sample_rate != SAMPLE_RATE:
            raise RuntimeError("Expected a 24 kHz CosyVoice2 model")
        if not model.add_zero_shot_spk(install.DEFAULT_REF_TEXT, install.DEFAULT_REF_WAV, VOICE):
            raise RuntimeError("Could not load the CosyVoice2 Mandarin reference")
        logging.info("CosyVoice2 loaded on %s", torch.cuda.get_device_name(0))
        return model

    def synthesize(self, text: str, speed: float) -> bytes:
        if self.model is None:
            self.model = self.load()
        pieces = [
            part["tts_speech"].squeeze(0).float().cpu().numpy()
            for part in self.model.inference_zero_shot(
                text, "", "", zero_shot_spk_id=VOICE, stream=False, speed=speed
            )
        ]
        if not pieces:
            raise ValueError("CosyVoice2 returned no audio")
        samples = trim_silence(np.concatenate(pieces))
        target = io.BytesIO()
        sf.write(target, samples, SAMPLE_RATE, subtype="PCM_16", format="WAV")
        return target.getvalue()


class SpeechServer(ThreadingHTTPServer):
    # On Windows, do not share a port with another listener using SO_REUSEADDR.
    allow_reuse_address = False

    def __init__(self, address: tuple[str, int], engine: CosyVoice, token: str):
        self.engine = engine
        self.auth = f"Bearer {token}".encode("utf-8") if token else b""
        self.synthesis = Lock()
        super().__init__(address, SpeechHandler)

    def get_request(self):
        conn, address = super().get_request()
        conn.settimeout(10)  # A stalled client must not hold open a request indefinitely.
        return conn, address


class SpeechHandler(BaseHTTPRequestHandler):
    server: SpeechServer

    def reply(self, status: int, mime: str, body: bytes):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path != "/health":
            self.send_error(404)
            return
        self.reply(200, "application/json", b'{"status":"ok"}')

    def do_POST(self):
        if self.path != "/synthesize":
            self.send_error(404)
            return
        auth = self.headers.get("Authorization", "").encode("utf-8")
        if self.server.auth and not hmac.compare_digest(auth, self.server.auth):
            self.send_error(401, "CosyVoice2 bearer token required")
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 16_384:
                raise ValueError("Invalid request size")
            data = json.loads(self.rfile.read(size))
            text = data.get("text")
            speed = data.get("speed", 1.0)
            if not isinstance(text, str) or not text.strip() or len(text) > 2000:
                raise ValueError("Invalid synthesis text")
            if data.get("voice") != VOICE or type(speed) not in (int, float) or not 0.7 <= speed <= 1.2:
                raise ValueError("Unsupported voice or speed")
        except (AttributeError, ValueError, TimeoutError):
            self.send_error(400, "Expected text, voice mandarin, and speed between 0.7 and 1.2")
            return

        if not self.server.synthesis.acquire(blocking=False):
            self.send_error(503, "CosyVoice2 is synthesizing another request")
            return
        try:
            audio = self.server.engine.synthesize(text, speed)
        except Exception:
            logging.exception("CosyVoice2 synthesis failed")
            self.send_error(500, "CosyVoice2 synthesis failed")
            return
        finally:
            self.server.synthesis.release()

        self.reply(200, "audio/wav", audio)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tts-root", type=Path, required=True, help="Existing Windows CosyVoice2 installation")
    parser.add_argument("--host", type=IPv4Address, default=IPv4Address("127.0.0.1"))
    parser.add_argument("--port", type=int, default=17349)
    parser.add_argument("--token-file", type=Path, help="UTF-8 file containing the bearer token")
    args = parser.parse_args()
    token = args.token_file.read_text(encoding="utf-8-sig").strip() if args.token_file else ""
    if not (args.host.is_loopback or args.host in TAILSCALE_RANGE):
        parser.error("--host must be a loopback or Tailscale IPv4 address")
    if not args.host.is_loopback and not token:
        parser.error("--token-file is required on a Tailscale address")
    if not (args.tts_root / "tts.py").is_file():
        parser.error("--tts-root must contain tts.py")
    if not torch.cuda.is_available():
        parser.error("CosyVoice2 needs a CUDA-enabled PyTorch installation on the workstation")

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    with SpeechServer((str(args.host), args.port), CosyVoice(args.tts_root), token) as server:
        logging.info("Listening on http://%s:%s", args.host, args.port)
        server.serve_forever()


if __name__ == "__main__":
    main()
