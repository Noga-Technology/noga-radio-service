# noga-radio-service

The Zigbee radio process of the NOGA hub. It owns one serial (or TCP) port to a Zigbee coordinator,
forms and keeps the network with [zigbee-herdsman](https://github.com/Koenkk/zigbee-herdsman) and its
`zstack` adapter (TI CC2652/CC1352 coordinators), opens and closes the join window on command, sends raw
frames on command, and emits the frames and radio events it receives, unchanged, over a local Unix socket
as JSON lines. It stamps every frame with a receipt sequence and a monotonic receipt time with the boot id.
It asserts no meaning: what a frame means is decided by another process of the hub, which talks to this
one only through that socket.

## Build

Node is pinned in `.nvmrc`.

```bash
npm ci && npm run build
npm test
```

Run: `node dist/cli.js serve`, with `NOGA_RADIO_PORT` (a device path such as `/dev/ttyUSB0`, or
`tcp://<host>:<port>`), `NOGA_RADIO_STATE` (the directory on disk that holds the network file, the closed forms of
herdsman's files and the service's events file: keep it private, it holds the network key), `NOGA_RADIO_DATA` (a
directory on tmpfs or ramfs, distinct from it: herdsman works there on copies rebuilt from disk at every start) and
`NOGA_RADIO_SOCKET`. The service writes nothing to stdout or stderr; its frames are on its socket (`stream`). `node
dist/cli.js` with no argument lists the commands. Forming a network is never automatic: it needs an explicit
`init-network --yes-form-new-network`.

## Licence

GPL-3.0-or-later. See `LICENSE`.

## Corresponding source

This repository is the corresponding source of the radio service shipped in NOGA OS releases. Each release
is tagged `radio-<noga release>`: the tag holds exactly the radio service of NOGA OS release `<noga release>`.
Tag `radio-0` is the first export and was not shipped in a release. Each commit is a fresh export (no history
of the private repository it is exported from); its message names the commit it was exported from.
