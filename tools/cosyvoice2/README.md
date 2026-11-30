# CosyVoice2 for FrameTell

Run `serve.py` in an existing Windows CosyVoice2-0.5B installation with CUDA-enabled PyTorch. It uses the installation's Mandarin reference audio and keeps the model loaded between requests.

On the Windows workstation, open PowerShell in the FrameTell checkout. Set `$tts` to the directory containing the existing `tts.py`, `env.ps1`, and Python environment.

```powershell
$tts = 'D:\Apps\tts'
. (Join-Path $tts 'env.ps1')
$server = (Resolve-Path .\tools\cosyvoice2\serve.py).Path
& (Join-Path $tts '.venv\Scripts\python.exe') $server --tts-root $tts
```

The default address is `http://127.0.0.1:17349`. For a FrameTell instance on another device in the same tailnet, add `--host <Windows Tailscale IPv4> --token-file <path to a private UTF-8 bearer-token file>` to the command. Use a randomly generated token and keep the file outside the repository.

In FrameTell, open **Settings → Voice → CosyVoice2** and enter the service URL and bearer token if set. Choose **CosyVoice2 Mandarin** as the film's voice. Keep the service running during narration. Its first synthesis request loads the model.

`GET /health` checks that the service is reachable. `POST /synthesize` accepts `{"text":"你好","voice":"mandarin","speed":1}` and returns 24 kHz mono PCM WAV. Send `Authorization: Bearer <token>` if the service uses a token.
