# Voice input

Press the microphone or `mod+shift+d`. Dictation also works in comments, annotations and review summaries. **Stop** lets you review the draft. **Send** finishes and submits immediately. Escape discards. Browser recording needs HTTPS or localhost. For a remote host use [Tailscale HTTPS](./remote-access.md#tailscale-https).

## Choose where audio goes

No audio is sent until you choose a destination. The first press of the microphone asks which connected machine should transcribe, with machines that are ready to use listed first. Recording starts once you pick one.

You choose once. All your devices and machines that share settings use the same destination, raw audio and transcript cleanup choices. Change the destination in **Settings → Voice → Transcribe with**, or choose **Off** there to hide the microphone everywhere. Microphone priority stays with each machine.

If a device can't use the destination, the microphone stays and a message says why. Nothing is recorded or sent elsewhere. This happens when the chosen machine is offline or not linked on that device, or when you chose Apple Speech and the device doesn't have it.

- **Connected environment**. Select the machine and download a model there. The host discards audio after transcription and won't silently switch hosts. M4A needs FFmpeg on the host's `PATH`.
- **Cloud**. Configure a key or [secret](./secrets.md) on the environment. It forwards audio to OpenAI, Grok, OpenRouter or ElevenLabs. Anyone with dictation access to the environment can use the key. iglo.code asks OpenRouter for zero data retention, but your account can allow safety retention.

**Clean up transcripts** sends the transcript and surrounding draft to a [text generation model](./text-generation.md), even after local dictation. Leave it off to avoid that extra request.

## Send a recording

Enable **Raw audio** for compatible models. Recordings can upload as soon as attached, skip transcription and remain in sent messages. Other models still dictate. Codex needs a CLI connection for audio. [Antigravity](./providers-antigravity.md#skills-and-attachments) allows 20 MiB per audio file. Audio-capable ACP agents receive up to 10 MiB of WAV per message.

## Troubleshooting

Under **Settings → Voice → Advanced**, use **Test microphone** for local playback, check microphone priority and choose **Models → Use model** after downloading. **Use existing** takes the path of a model file already on that environment. **Recognition** sets GPU or CPU use, streaming and when an idle model unloads. Add unusual terms to your dictionary, or to a project's under **Advanced → Dictionary**. To hide the microphone turn off both transcription and raw audio.
