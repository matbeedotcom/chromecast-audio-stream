# Audio Cast (chromecast-audio-stream)

Play everything your Windows PC plays on Chromecasts, speaker groups, and any phone or computer with a browser, all in sync.

<img src="docs/panel.png" width="320" alt="The Audio Cast panel with one speaker playing">

- **No drivers.** Windows' own loopback capture is used. No DLL to register, no Visual C++ runtime, no ffmpeg, no administrator rights.
- **EchoSync.** Speakers that are seconds apart are lined up by listening to them (see below).
- **Real names and groups.** Speakers show the name you gave them in Google Home. Groups are listed too.
- **Lossless.** 48 kHz, 16-bit stereo, sent as is.
- **Mutes the PC while casting**, and gives the sound back afterwards, even after a crash.
- **Any browser is a speaker.** Open the link from Settings on a phone, or point a Raspberry Pi at it.

## Install

Download the installer or the portable version from the [releases](https://github.com/matbeedotcom/chromecast-audio-stream/releases), start it, and click the cast icon next to the clock. If you build it yourself, see [Development](#development).

## EchoSync

Every Cast device buffers a different amount, so the same stream comes out of a TV and a kitchen speaker at different times. Speaker groups solve that for some devices, but not for a TV, a group and a phone together.

Press **Sync speakers**. Each speaker plays its own half-second hiss, the PC's microphone hears them arrive, and the speakers that are early are held back by exactly the difference. A second round checks the result. The microphone is only open while this runs, and nothing is saved or sent anywhere.

Sync again after a speaker reconnects, because it may buffer differently.

The panel also shows how far each speaker is behind the PC. For video, enter that as a negative audio delay in your player (VLC: Tools > Track Synchronization).

## Command line

Works on Windows, Linux and macOS with Node.js 22 or newer. It casts raw PCM (48 kHz, 16-bit, stereo) from standard input:

```sh
node src/cli.js list
ffmpeg -i song.mp3 -f s16le -ar 48000 -ac 2 - | node src/cli.js play Kitchen
# Linux: cast everything the computer plays
parec --format=s16le --rate=48000 --channels=2 -d @DEFAULT_MONITOR@ | node src/cli.js play "Living room"
```

## Troubleshooting

**"This speaker cannot reach your PC."** The speaker connected but could not fetch the sound. Allow Audio Cast in Windows Firewall for private networks (TCP port 8010), and check that your network is set to Private.

**A speaker is missing.** It must be on the same network, and the router must not isolate wireless clients. You can add a speaker by its IP address in Settings. For a group, add the port as well: `192.168.1.20:32187`.

**The PC keeps playing while casting.** Some output devices, many Bluetooth ones among them, also silence the recording when Windows mutes them. Audio Cast notices this and leaves the PC playing. Choose another output device in Windows sound settings to cast with the PC muted.

**There is a delay.** Cast devices buffer before they play, usually for a few seconds, and an app cannot turn that off. Audio Cast keeps the delay from growing over time.

## Development

```sh
npm install
npm start          # run the app
npm test           # unit tests, with simulated Chromecasts and a simulated room
npm run test:app   # the real app against a simulated Chromecast (Windows, needs a sound output)
npm run dist       # installer and portable version in dist/
```

| Where | What |
| --- | --- |
| `src/core` | Discovery, casting, streaming, EchoSync. No Electron, no UI. |
| `src/app` | The tray app: capture, panel, settings. |
| `src/cli.js` | The command line tool. |

## Alternatives

[ChromeCast-Desktop-Audio-Streamer](https://github.com/SamDel/ChromeCast-Desktop-Audio-Streamer), [Music Caster](https://github.com/elibroftw/music-caster/), and [Soundcast](https://github.com/andresgottlieb/soundcast) for macOS.
