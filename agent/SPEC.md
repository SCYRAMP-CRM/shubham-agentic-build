# Device agent: phase 1 spec (F-004)

The why lives in `design/features/F-004-device-link.md` (Round 2, Route A), and the evidence
in `design/features/F-004-research-round2.json`. This file is the build contract: what to
build, the module boundaries, and the exact flows. If the research contradicts something
here, follow the research and fix this file in the same change.

## Phase 1 scope

"At home": everything works on one LAN, with no router and no admin changes.

- The hub (this server PC) runs unmodified RustDesk servers hbbs and hbbr 1.1.16, plus this
  agent.
- Members (the laptop, any PC) run this agent.
- A member pairs with the hub once, then keeps a pinned, mutually authenticated TLS 1.3 link
  to it. **Same network first:** a direct TLS probe to the hub's LAN address.
- Otherwise the member goes through hbbs:
  - hbbs's LAN answer (FetchLocalAddr) gives a direct TLS connection to the hub;
  - otherwise the relay through hbbr.
  The relay path is proven on the LAN with How to connect set to Relay only. Phase 2 only
  adds the public endpoints (router forwards).
- **Tailscale** (added 2026-10-29, Shubham asked for it): when both PCs run Tailscale, the
  hub also listens on its Tailscale address, and a member away from the hub's network links
  there before it tries hbbs. It works before the firewall in front of the hub is opened, and
  stays optional: a PC without Tailscale uses the other ways.
- **How to connect** (the `route` setting, chosen on each member's Devices page): `auto`
  (same network, Tailscale, then hbbs/hbbr), `tailscale` (Tailscale only), `rustdesk` (same
  network, then hbbs/hbbr) or `relay` (hbbr only, for testing). The hub accepts every way.
- RustDesk remote screen ("Mode 1"): the member opens a loopback port, pipes it over the
  link to the hub, and the hub pipes it to RustDesk's direct-access port 21118.
- A Devices page in the app.

Not in phase 1: member-to-member links, members registering with hbbs, start at logon,
Windows services, Mode 2 (RustDesk installs moved onto our hbbs), the phone, and hole
punching (never: pure Node on Windows can't).

## Runtime and layout

- TypeScript run directly by Node (type stripping, Node ≥ 22.18; this PC has 24.22.1).
  **No build step.** Erasable syntax only: no enums, no namespaces, no parameter
  properties. Relative imports keep the `.ts` extension. `tsconfig.agent.json` type-checks
  `agent/` and `shared/` in `npm run build` (strict).
- One dependency: `protobufjs` 8.8.1 (BSD-3). Everything else is `node:*`. X.509
  certificates come from our own tiny DER builder (Ed25519), with no certificate library.
- Tests: `node:test` + `node:assert/strict`, files `agent/**/*.test.ts` (and, since F-005,
  `shared/**/*.test.ts`), run with `npm run test:agent`. The slow end-to-end test with real
  hbbs/hbbr is `agent/test/e2e.ts`, run with `npm run test:e2e`. It is not named `*.test.ts`, so
  neither the merge queue nor the skip list sees it, and nothing runs it unless a person does
  (last logged run: 11 Nov 2026, 12 of 12 on a rerun). `agent/test/rustdesk-server-real.ts` and
  `agent/test/codex-real.ts` are manual tools of the same kind.
- Code style: match `src/` and `feature-log.ts`. Short comments that say why. No classes
  where a function will do.

```
agent/
  main.ts                 entry: parse flags, load config, start everything, log
  config.ts               state root, config.json, ports, env overrides
  log.ts                  tiny logger: console + rotating file in <state>/agent/logs
  net.ts                  LAN address/subnet detection, private-address checks
  rendezvous/
    rendezvous.proto      copy of design/features/F-004-probes/round2/sad-rendezvous.proto
    codec.ts              BytesCodec framing + AddrMangle (port of round2/wire.mjs)
    messages.ts           protobufjs: encode/decode RendezvousMessage
    hbbs.ts               UDP registration loop + push handling; TCP one-shot sends; PunchHoleRequest
    relay.ts              connect to hbbr with RequestRelay{uuid, licence_key}
  link/
    der.ts                minimal DER writer (only what a self-signed Ed25519 cert needs)
    identity.ts           device key + self-signed cert + device id + persistent uuid
    tls.ts                pinned mutual TLS 1.3 over any socket; SAS check number
    mux.ts                one TLS link: JSON control channel + byte streams + ping/RTT
  hub/
    rustdesk-server.ts    fetch (sha256-pinned) + supervise hbbs/hbbr; status; key
  pairing.ts              codes, requests, SAS, approve/reject; member-side join
  devices.ts              devices.json (hub allowlist / member's pinned hub)
  connect.ts              same-network-first + hbbs + relay orchestration, both roles
  links.ts                live links, reconnect, re-probe, per-device Location/Path/evidence
  discovery.ts            UDP 21222 LAN query/answer for "find the hub"
  rustdesk.ts             find RustDesk.exe, --get-id, Mode 1 tunnel + --connect
  api.ts                  HTTP + WebSocket API on 127.0.0.1 (shared/agent-api.ts)
  local-host.ts           which requests are the app's own pages (Vite's proxy and api.ts)
  scripts/
    fetch-rustdesk-server.ts   npm run setup:hub
    firewall-hub.ps1           admin: LocalSubnet (phase 1) or Any (phase 2) inbound rules
  test/
    e2e.ts                hub + member on this PC against real hbbs/hbbr
    fake-rendezvous.ts    stand-in hbbs/hbbr routing like 1.1.16, for the unit tests
    loopback-hub.ts       a whole hub on 127.0.0.1, for the unit tests
shared/agent-api.ts       API types (already written: the contract with the UI)
```

## State, config and ports

- State root: `SAD_HOME` env, else `%LOCALAPPDATA%\shubham-agentic`, which is outside the
  repo. Under it:
  - `agent/config.json`: `{ role, name, ports: { peer, api, discovery, hbbs, hbbr }, publicHost, lanAddress?, route, stayReachable, stablePorts? }`
    (`stablePorts` `{on, share, chat1, chat2, screen, updates}`: this PC's stable ports, see "Stable ports per PC")
    (`route` is `auto` when missing; a file from before it with `forceRelay: true` reads as `relay`;
    `stayReachable` is true when missing, F-006 › Reachable)
  - `agent/identity/device.key` (PKCS#8 PEM), `device.crt` (PEM), `uuid` (16 random bytes, hex)
  - `agent/api-token` (32 random bytes, hex; created at first start; read by Vite's proxy)
  - `agent/devices.json`
  - `agent/logs/agent-YYYYMMDD.log` (kept 14 days)
  - `rustdesk-server/`: hbbs.exe, hbbr.exe, then at runtime hbbs.ini, id_ed25519(.pub),
    db_v2.sqlite3 and logs/. The exes always come from the canonical
    `%LOCALAPPDATA%\shubham-agentic\rustdesk-server\` (`paths.rustdeskServerBin`), even
    under `SAD_HOME`, so a test with a temp `SAD_HOME` still runs the one exe path the
    firewall knows; only the working folder (`paths.rustdeskServer`) moves.
- Defaults:
  - role `member`; `--role hub` on the command line persists it
  - name = `os.hostname()`
  - publicHost `61.246.245.66`
  - ports: peer **21220** (TCP, hub listens), api **21221** (TCP, 127.0.0.1), discovery
    **21222** (UDP), hbbs **21216** (also uses 21215 and 21218), hbbr **21217** (also
    uses 21219)
  - `SAD_API_PORT`, `SAD_PEER_PORT`, `SAD_DISCOVERY_PORT`, `SAD_HBBS_PORT`,
    `SAD_HBBR_PORT`, `SAD_RUSTDESK_DIRECT_PORT` (default 21118) override them, for tests.
    The overrides apply at load and are never written back; the direct port is
    `Config.rustdeskDirectPort`, not a config.json key.
  - In a hand-edited config.json a missing key takes its default and a wrong one is an
    error that names the key (never silently ignored).
- Never use 127.0.0.1 to reach hbbs (21215) or hbbr (21217): loopback callers get their
  admin consoles. Always use the LAN address. The hub registers from its LAN address too,
  so that hbbs sees it inside `--mask`.
- `net.ts` LAN detection: IPv4 from `os.networkInterfaces()`, keeping only addresses that
  are not internal, not 169.254/16 and not 100.64/10, on adapters whose name does not match
  `/tailscale|vethernet|wsl|hyper-v|virtualbox|vmware|loopback|bluetooth/i`. The config's
  `lanAddress` wins when set (`"192.168.1.118"`, or `"192.168.1.118/24"`; an address no
  adapter has right now keeps its own prefix, else /24). Expose `localSubnets(): {address, cidr}[]`
  (also `prefix`, `broadcast`, `adapter`; the main one first), `primaryLan()`,
  `inLocalSubnet(ip)` and `isPrivate(ip)` (RFC 1918, plus IPv6 unique-local).

## Ports for tests and for the app's own services (order of5a0, 16 Nov 2026; Lead's rule)

The floor's rule, as Lead set it:

> Test servers take 127.0.0.1, 50000-64999. New long-lived app services take 65000 and up. Stable ports is a known pre-existing exception — its default blocks are 51011-51999, inside the test band; it is off by default and never on in test mode. NO service may assume its band is exclusive, because Stable ports' Change can move a block anywhere up to 65535.

- Why 65000 and up is still not anyone's own: this Server's Windows ephemeral range is 49152-65535 (`netsh int ipv4 show dynamicport tcp`), which
  contains every port above 50000, so an outgoing connection (or one in TIME_WAIT) can hold any of them at any moment; and Stable ports' Change can
  put a block there. A service in this band therefore takes the first free port of a range at each start and writes down the one it got (the
  WhatsApp backend: 65000-65099, see "F-223"); pinning one literal port brings the collision back.
- Reserving a port through Windows (`netsh int ipv4 add excludedportrange`, administrator) does not help: it refuses our own bind too (WSAEACCES).

## Identity (link/identity.ts)

- Ed25519 keypair via `crypto.generateKeyPairSync('ed25519')`. It is never silently
  overwritten: if one file of the pair is missing, refuse and say how to reset.
- A self-signed X.509 v3 certificate from `der.ts`:
  - serial: 16 random bytes, positive
  - issuer and subject: `CN=sad-<id>`
  - validity: from now − 1 day to + 20 years
  - SPKI: `publicKey.export({type:'spki', format:'der'})`
  - signature algorithm: Ed25519, OID 1.3.101.112 with no parameters
  - signed with `crypto.sign(null, tbs, key)`
  - extensions: basicConstraints (critical, not a CA), keyUsage digitalSignature
    (critical), extKeyUsage serverAuth + clientAuth
  The test must load it with `new crypto.X509Certificate(pem)` and check `.verify(publicKey)`.
- `spkiSha256` = sha256(SPKI DER). Device `id` = lowercase RFC 4648 base32 of
  `spkiSha256`, first 16 characters.
- `uuid`: 16 random bytes, persisted. hbbs binds an ID to its first uuid forever, so a
  missing or malformed `uuid` next to an existing key pair is refused too. A brand-new key
  pair keeps a valid `uuid` already on disk.
- API: `loadOrCreateIdentity(dir, log?): Promise<Identity>` with
  `{ id, key: KeyObject, keyPem, certPem, spkiSha256: Buffer, uuid: Buffer }`. Also
  exported: `spkiSha256(publicKey)`, `deviceId(spkiSha256)`, `base32(buf)`,
  `makeCertificate(key, id)`.

## Pinned mutual TLS (link/tls.ts)

- Use `tls.connect({ socket, key, cert, minVersion: 'TLSv1.3', rejectUnauthorized: false, checkServerIdentity: () => undefined })`.
  The server side uses
  `new tls.TLSSocket(socket, { isServer: true, key, cert, requestCert: true, rejectUnauthorized: false, minVersion: 'TLSv1.3' })`
  or a `tls.Server` with the same options.
- After `secureConnect`/`secure`, read `getPeerX509Certificate()`, compute the peer's
  `spkiSha256` and `id`, and call the caller's `verifyPeer(id, spkiSha256)`, which returns a
  boolean (or a promise of one; a throw refuses). On false, destroy the socket. No peer
  certificate at all, or a non-Ed25519 one, also means destroy.
- On the client, `secureConnect` comes before the server has checked the client's
  certificate, so a refused client sees its handshake succeed and then the socket close.
- `sas(tlsSocket, memberNonce, hubNonce)`: `exporter = exportKeyingMaterial(32, 'EXPORTER-sad-pairing-sas', <empty context>)`
  (TLS 1.3 treats no context as an empty one; Node's typings require the argument), then
  `uint32(sha256(exporter ‖ memberNonce ‖ hubNonce)) mod 1,000,000`, zero-padded to 6 digits.
  The nonces are 32 random bytes each (`NONCE_BYTES`). Both ends must get the same value for
  the same nonces. Test this.
  - **Changed from the exporter alone (review, 2026-10-29).** In TLS 1.3 the server sends
    the last inputs to the exporter (ServerHello.random, its certificate and signature) after
    it has seen the ClientHello, so a machine in the middle playing the hub could grind its
    ServerHello (an Ed25519 signature and a few HKDFs a try, about 25 µs) until the member's
    number equalled the one of its own session with the real hub; with many idle sessions
    open to the hub, a handful of tries did. The nonces close that: see Pairing.
- API (each takes an optional `log?: (msg) => void` last):
  - `tlsClient(socket, identity, verifyPeer, timeoutMs): Promise<{ tls, peerId, peerSpki }>`
  - `tlsServer(socket, identity, verifyPeer, timeoutMs): Promise<{ tls, peerId, peerSpki }>`
    `timeoutMs` covers the handshake and `verifyPeer`; on timeout both sockets are destroyed.
  - `listenTls(host, port, identity, onSocket, { timeoutMs = 10 s, maxPending = 32, maxPendingPerIp = 8, log }) → Promise<net.Server>`
    (resolves once listening): the hub's listener. Any Ed25519 client certificate completes
    the handshake; `onSocket({ tls, peerId, peerSpki })` decides there: paired device, or
    pairing. One IP may hold at most `maxPendingPerIp` handshakes, so a single PC stalling
    them (10 s each) can't take every slot.
  - `tlsSide(tls) → 'client' | 'server'`: which end a socket from tlsClient/tlsServer is
    (the mux uses it for stream IDs).

## Link multiplexing (link/mux.ts)

- Frames on the TLS stream: `u8 type | u32 streamId | u32 length | payload`, with
  big-endian integers and a maximum payload of 64 KiB. Types:
  - 0: control (UTF-8 JSON, streamId 0)
  - 1: open (JSON `{kind, ...}`)
  - 2: data
  - 3: close. Empty payload: "no more data from me" (a half-close; the stream is gone once
    both sides have sent it). A UTF-8 reason as payload: abort, and the receiver destroys
    its stream without an `'error'` event.
  - 4: open-result (JSON `{ok, error?}`)
  - 5: window (u32 credit, see below)
- Control messages are `{ t: string, ... }`:
  - `hello {id, name, role, version, rustdeskId}`, sent by both sides first
  - `ping {n, at}` / `pong {n, at}`: every 5 s, the first one at once. RTT is measured on
    pong. The link is dead after 15 s without any frame. hbbr also cuts a pipe that has
    been idle for 30 s.
  - `bye {reason}`
  - ping, pong and bye are handled inside the mux and never reach `onControl`, so the
    first message `onControl` sees is the peer's `hello` (or `pair-request`).
- Streams: the opener picks odd IDs (client) or even IDs (server), and the receiver accepts
  or refuses through the handler it registered for `kind`. Each stream is a `Duplex`.
- **Backpressure is per stream (changed from pause/resume on the TLS socket):** each side
  may have at most `WINDOW` = 1 MiB of a stream sent but not yet read at the other end;
  a `window` frame hands credit back once the reader has consumed a quarter window. The
  TLS socket is always read, and a full TLS socket holds writers back. Pausing the whole
  socket deadlocked two parallel echo streams in the test (each side's paused echo held
  the socket its peer needed to make progress) and also stopped pings and bye during a
  stall. 1 MiB is about 3 MB/s per stream at a 300 ms Wi-Fi RTT.
- Protocol errors close the link: an unknown type, a payload over 64 KiB, bad JSON, an
  open with the wrong parity or a live ID, a peer sending past its window.
- API: `createMux(tls, { side?, onControl?, onOpen?, pingMs?, deadMs?, openTimeoutMs?, log? })`
  → `{ send(ctl), open(kind, meta): Promise<Duplex>, rtt(): number|null, lastSeen(), streams(), closed(): string|null, close(reason), on('close', reason => …) }`.
  - `onOpen` is `{ [kind]: (meta) => (stream) => void }` (sync or async): return what to do
    with the stream once it is open, or throw to refuse with that message.
  - `side` defaults to `tlsSide(tls)`. `openTimeoutMs` (30 s) caps the wait for open-result.
  - Close reasons: the local reason; `peer: <reason>` after a bye; `timeout: nothing heard
    for 15 s`; `protocol error: …`; `the connection closed`. Closing the link destroys all
    its streams and rejects pending opens.

## RustDesk wire (rendezvous/*)

None of these modules imports config.ts, net.ts or log.ts: they take parameters and an
optional `log?: (msg: string) => void`.

- `codec.ts`: port `design/features/F-004-probes/round2/wire.mjs` to TS: `frame`,
  `Deframer` (optional `maxLength`; set `raw` to pass bytes through), `mangle(ip, port)` /
  `unmangle(bytes) → {ip, port}` (v4 and v6; a v4-mapped IPv6 mangles as IPv4, as
  try_into_v4 does; a bad length throws), plus `parseHostPort('host:port' | '[v6]:port')`.
  Bring its 37 checks along as `codec.test.ts`.
- `messages.ts`: load `rendezvous.proto` with protobufjs once, field names kept snake_case
  as in the schema. Export `encode(msg: Outgoing): Buffer`, where `Outgoing` is typed as a
  RendezvousMessage with exactly one union field set, e.g.
  `encode({ local_addr: { socket_addr, local_addr, relay_server, id, version } })`, and
  `decode(buf): Decoded`, a union of `{ kind, body }` typed per kind (`Bodies`).
  - Encoding follows proto3: default values stay off the wire, while a set oneof member is
    always written. encode throws on a field name the schema lacks (`licenceKey`), an
    unknown enum name, or two members of one oneof.
  - Decoded bodies have every field, absent ones at their proto3 default. Enums are names
    (`'OFFLINE'`), or the number when unknown. Bytes are Buffers. `union` names the set
    oneof member (`is_local`, `pk`).
  - Unknown union fields (for example ConfigUpdate, which hbbs sends to a low `serial`)
    decode to `{kind: 'unknown', body: {field}}`. Bytes that are not protobuf decode to
    `{kind: 'invalid', body: {error}}`. decode never throws.
- Transport rules (hbbs 1.1.16, `rendezvous_server.rs`):
  - UDP datagrams carry a bare RendezvousMessage, with no length prefix.
  - TCP uses BytesCodec frames.
  - Replies from the controlled side (LocalAddr, RelayResponse, PunchHoleSent) each go on
    a **new** TCP connection to hbbs, one message per connection, and hbbs closes it
    (`handle_tcp` returns false, 507-532).
  - hbbs drops any TCP connection 30 s after the last frame it got (1182).
  - hbbs answers a PunchHoleRequest connection **once**: the answer takes the stored sink
    (814-819). A RequestRelay sent later on the same socket is still forwarded to the peer
    (493-506), but no RelayResponse comes back on it. So the controller joins hbbr with its
    own uuid and does not wait.
  - `punch_hole_response.failure` defaults to `ID_NOT_EXIST` (0). A response is a refusal
    only when `socket_addr` is empty, as RustDesk's client reads it (client.rs:995).
  - On its way to the controller, hbbs swaps RelayResponse's `id` for the signed `pk`
    (510-514). It also rewrites `relay_server` to `local-ip` when the controller is inside
    `--mask` (516-523).
- `hbbs.ts`:
  - `startRegistration({ hbbs: 'ip:port', bindAddress, id, uuid, pk, onPush, relayAllow?, everyMs?, log? })`:
    one UDP socket bound to `bindAddress:0`. It sends `RegisterPeer{id, serial: 0}` at once
    and every 12 s. On `RegisterPeerResponse{request_pk: true}` it sends
    `RegisterPk{id, uuid, pk}`, where pk is the 32-byte spkiSha256. On `RegisterPkResponse`
    it logs the result.
    - `onPush(kind, body)` receives `punch_hole`, `fetch_local_addr` and `request_relay`,
      and only from hbbs's own address and port. If it returns a promise, the push counts
      as pending until the promise settles.
    - It returns `{ stop(), lastOk(): Date|null }`. lastOk is the last
      RegisterPeerResponse without request_pk, or the last RegisterPkResponse OK.
    - A socket error closes the socket; the next tick opens a new one.
  - `sendOneShot(hbbs, msg, { timeoutMs?, localAddress? })`: TCP connect, write one frame,
    end, and resolve when hbbs closes the connection.
  - `punchHoleRequest(hbbs, { id, licenceKey, version, timeoutMs?, localAddress?, log? }) → Promise<PunchAnswer>`:
    sends `PunchHoleRequest{id, nat_type: SYMMETRIC, licence_key, conn_type: DEFAULT_CONN, version}`
    and keeps the socket open for the answer (30 s cap). `PunchAnswer` is
    `{ kind: 'punch_hole_response'|'relay_response', body, socket, send(msg): boolean, close() }`.
    `send` writes a RequestRelay on the punch socket and returns false once that socket has
    closed; then use `sendOneShot`.
  - `punchFailure(body) → string|null`: `'OFFLINE'`, `'ID_NOT_EXIST'`, `'LICENSE_MISMATCH'`,
    `'LICENSE_OVERUSE'` or `other_failure`; null when the response carries an address.
  - `relayAllowed(relayServer, allow) → boolean`: an exact host:port match. Use it on
    `relay_response.relay_server` too.
  - `connectTcp(addr, timeoutMs, localAddress?)`: the TCP dial that relay.ts shares.
- `relay.ts`: `joinRelay(hbbr: 'ip:port', { uuid, licenceKey, id?, role?, timeoutMs?, localAddress?, log? }) → Promise<net.Socket>`.
  It connects and writes the framed `RequestRelay{uuid, licence_key, id, conn_type}`. After
  that the socket is a raw pipe. The **controlled** side then writes the 4-byte marker
  `SAD1`, and the **controller** waits for exactly those 4 bytes before starting TLS: the
  marker proves hbbr paired the two streams. Give up after 30 s.
  - `role: 'controlled'` writes `SAD1` and resolves once it is flushed.
  - `role: 'controller'` resolves once `SAD1` has arrived. The socket comes back **paused**,
    with any later bytes put back: TLS takes it as it is, while a plain reader must call
    `resume()`.
  - Without a role, do the marker step yourself with `writeMarker(socket)` /
    `awaitMarker(socket, timeoutMs)`.
  - hbbr closes the stream without a word on a wrong licence_key, and parks a lone stream
    for 30 s (relay_server.rs:425-462). The controller sees either one as a close before
    the marker.
- Allowlist: every `relay_server` received from hbbs must be one of ours: the hub's
  `lan:hbbr` or `publicHost:hbbr`. Anything else is dropped and logged. Rate-limit pushes
  to at most 5 pending and 20 a minute.
  - startRegistration does both when `relayAllow` is given; all three push kinds are
    checked.
  - Drop notes in the log are throttled to one per 10 s.
  - **Per requester (review, 2026-10-29).** hbbs forwards a RequestRelay without any key
    check (493-506), our ID is handed out by discovery and our hbbr address is predictable,
    and each forged `request_relay` holds its slot about 30 s (hbbr parks the hub's lone
    stream). Five such frames used to keep every slot full and starve the members. So the
    budget is also kept per requester, by the IP hbbs writes into the push's `socket_addr`
    (the sender's own TCP peer, 500, which can't be forged): at most 2 pending from one IP,
    and untrusted requesters share 4 of the 5 slots. `startRegistration({ trusted?(ip) })`
    marks the rest: the hub passes "a paired member's last link came from this IP"
    (`HubLinks.knownIp`), and those may take the fifth slot and are not held back by the
    per-minute cap. Not done (an open issue): authenticating the uuid itself (a per-member
    relay secret from pairing, `uuid = <memberId>.<nonce>.<hmac>`), which would let the hub
    drop forged pushes before it joins hbbr.

## The flows (connect.ts)

The member is the controller; the hub is the controlled side. Every attempt ends the same
way: TLS with the hub's SPKI pinned, our `hello`, then the hub's `hello` within the step's
cap. The hub checks our certificate only after the handshake, so a close before its hello
is a **refusal**: it is the hub's own answer, no other path is tried, and the evidence says
"The hub refused this PC: <reason>". A hub answering with another key is not taken on any
path ("answered as device X, not the paired hub Y").

1. **Direct probe (same network first).** For each hub LAN endpoint (from pairing) that is
   in a local subnet, try TCP with a 3 s timeout, then `tlsClient` with the hub's pinned
   SPKI, then exchange `hello`. Total cap 5 s; the first success wins.
   - Result: path `lan-direct`, location `same-network`.
   - Runs when the route is `auto` or `rustdesk`; skipped with the test-only
     `SAD_TEST_SKIP_DIRECT=1`.
   - Also tried, all at once with the stored one: `ConnectOptions.lanPeers`, the addresses
     LAN discovery heard the pinned hub's ID answer from ("Direct: the hub answered on this
     network from …; trying it too"). Discovery is not authenticated, but the pin is: an
     impostor there fails TLS like any wrong key. This is how a member finds a hub whose LAN
     address changed (no fixed lease in phase 1), since everything it stored names the old
     address.
1b. **Tailscale.** Runs when the route is `auto` or `tailscale`. Needs the hub's
   `tailnet` endpoint (from pairing or its hello) and this PC's own Tailscale address
   (`tailnetAddress()`: an address in 100.64.0.0/10 on Tailscale's adapter); otherwise it is
   skipped with a line saying which end lacks it. TCP with a 5 s timeout, then pinned TLS and
   hellos, 10 s in all.
   - **When the hub moved to another tailnet (F-110, 5 Nov 2026)** its stored address is dead, and it
     cannot be refreshed because the refresh comes in the hello of a link that cannot come up.
     So, in `probeTailnet`: (1) all at once, the stored address and the hub's name (`tailnetName`
     in the bundle: its full name on the tailnet, then that name's first label, which a new
     tailnet keeps; an older record has neither, so the hub's own name as a label, "Server" →
     "server"); (2) if none answers, `tailscale status --json` (read-only, injected runner,
     `tailnet-peers.ts`) and the hub's port on every other online PC of THIS PC's tailnet, PCs
     named like the hub first, at most 12, 3 s TCP each. Who is the hub is decided by the pin
     (its ID and key hash), never by a name or address: any other PC fails TLS before this PC
     says anything. The hub's hello then refreshes `tailnet` and `tailnetName` in the record.
   - When nothing answers, the row's last evidence line says why in plain words: "This PC is on
     the tailnet X, but the Server was last on Y. Sign this PC in to …" when the names differ,
     else "None of the N other PCs on this PC's tailnet answered as the Server …". A hub that
     answers but has removed this PC gets "… does not know this PC … Pair it again …". This is the
     line the Hub page shows under the name, so it no longer sits at "Connecting…" or a bare
     "Every path failed".
   - The old way, the stored address only, is `"tailnetSearch": false` in config.json (missing =
     on). Nothing is stored in the build: a publish carries no address.
   - **Which tailnet each end is on** (shared/agent-api.ts › `TailnetCompare`, on a member's row for its hub as
     `tailnet`): this PC's tailnet name suffix (`tailscale status --json`, read in the background at most once
     a minute, `tailnet-peers.ts` `suffix()`) against the suffix of the name the hub last told. `different` only
     when both are known and differ, with one plain sentence (`message`) to show; `fresh` is whether the hub
     said it on the link that is up now. Unknown or equal: no message.
   - **When the hub does not know this PC any more (F-112)**: the hub answered and said "not paired". The state's
     `hubRefused` {hubId, hubName, address (ip:port it answered from, never a relay's), reason, since} tells the page to
     offer Join a hub with that address filled in; the saved record stays (the default) until the user forgets it:
     `POST /hub/forget` {hubId} on a member clears the saved hub only (this PC's identity, settings and saved passwords
     stay; the old devices.json is kept as devices.json.before-forget), after which `self.paired` is false and Join
     a hub is offered. A different hubId is 409; no hub saved is a no-op ({forgot: null}).
   - **An address typed by hand (F-113)**: `POST /hub/address` {hubId, address} on a member saves `manualAddress` in the
     hub record ('host:port'; an IPv4 address or a name; the port may be left out; "" clears it) and connects at once.
     It is step 0: tried first on every route but Relay only, then the steps above still run. The pin is checked as on
     every path, so another PC at that address is refused ("wrong-pc"), never taken for the hub. The state's `hubAddress`
     {address, result: checking|accepted|refused|wrong-pc|no-answer, detail, at} says how the last try went. The hub's
     hello never changes it; joining a hub again clears it.
   - Result: path `tailscale`, location `internet` (Tailscale says nothing about where the
     hub is).
   - On `tailscale` a failure here ends the attempt ("No link over Tailscale"); on `auto`
     it goes on to step 2.
   - It comes before hbbs because, away from the hub's network, hbbs at the public address
     may not answer at all until the hub's firewall forwards it.
2. **Through hbbs.** Try the hbbs endpoints in order: the hub's `lan:hbbs` if it is in a
   local subnet, then `publicHost:hbbs`. Send `punchHoleRequest({id: hubId, licenceKey, version})`
   and wait up to 10 s (the hub answers through hbbs).
   - `punch_hole_response` with `is_local` and `socket_addr`: unmangle it and try TLS there
     (5 s cap) → path `hub-lan`, location `same-network`. If the route is `relay`, or this
     fails, go to step 3. On `relay` the request is still sent and the LAN answer set aside
     ("Relay only: not using hbbs's LAN answer").
   - `relay_response {uuid, relay_server}`: check it against the allowlist, then
     `joinRelay`, wait for `SAD1`, then `tlsClient`. The path is `relay-lan` if the
     relay_server host is in a local subnet, otherwise `relay-internet`.
   - `punch_hole_response.failure` (`OFFLINE`, `ID_NOT_EXIST`, `LICENSE_MISMATCH`) →
     location `offline` (the first two) or `unreachable`, with the evidence line.
   - On one LAN hbbs 1.1.16 always sends FetchLocalAddr (both ends inside `--mask`:
     `same_intranet`, 728-760), so in phase 1 the relay is reached through step 3. The
     PunchHole → `relay_response` path is for a member outside the mask (phase 2); the unit
     tests prove it against a stand-in hbbs.
   - hbbs reached but silent (no answer in 10 s, the hub's push lost): step 3 still runs,
     as a one-shot.
3. **Ask for a relay.** Pick a random uuid and send
   `RequestRelay{id: hubId, uuid, relay_server: <hub lan or public hbbr>, licence_key}` to
   hbbs: on the punch socket if it is still open, else as a one-shot. Then `joinRelay`,
   `SAD1` (30 s cap), `tlsClient` (10 s, hello included) → `relay-lan` / `relay-internet`.

Hub, on hbbs pushes (`answerPush`; startRegistration has applied the allowlist and the rate
limit):
- `fetch_local_addr {socket_addr, relay_server}` → one-shot
  `LocalAddr{socket_addr (echoed byte for byte), local_addr: mangle(hubLan, peerPort), relay_server, id: hubId, version}`.
  `local_addr` is the hub's own TLS listener (RustDesk instead listens on the reused local
  port of its hbbs connection; we have a listener already).
- `punch_hole {socket_addr, relay_server}` → check the allowlist, generate a uuid, one-shot
  `RelayResponse{socket_addr (echoed), uuid, relay_server, id: hubId, version}`, then
  `joinRelay(relay_server, {uuid, licenceKey})`, write `SAD1`, then
  `tlsServer(… verifyPeer: in allowlist)`.
- `request_relay {uuid, relay_server}` → check the allowlist, then `joinRelay`, `SAD1`,
  `tlsServer`.
- The hub always joins **its own hbbr at its LAN address** (`lan:hbbr`), whichever of its two
  addresses the push names: both are the same hbbr, and this avoids a hairpin through the
  router. It joins from its LAN address and gives the member's TLS 40 s (hbbr's 30 s park
  plus 10 s), since the member may arrive last.
- Relayed members are pinned in the TLS step (`verifyPeer` = the allowlist), so a removed
  member sees the socket close before the hub's hello.

**hello**, sent first by both sides: `{t:'hello', id, name, role, version, rustdeskId, screen}`.
- The member adds `path` (how it came) and `evidence` (its last 8 lines). The hub shows them
  as "<name> says: …" and takes `path` from it (the member is authenticated); location is the
  hub's own judgement: the member's address (the TCP peer, or for a relay the address hbbs
  saw, from the push's socket_addr) inside one of its subnets → `same-network`, else
  `internet`.
- The hub adds `hub`: its current details, as in pair-result. The member refreshes its stored
  copy (name, LAN and public endpoints, licenceKey) but never the pin, so a new LAN address or
  hbbs key reaches members on their next link.
- `screen`: whether this side's RustDesk direct-access port answers (see RustDesk).
- Later control messages: `{t:'status', screen}` (either way, on change), `{t:'check'}` (hub to
  member: run the decision again, the hub's "Check again"), `{t:'hub', hub}` (hub to members,
  when its details change).

Location and path are recorded per device, with an `evidence` line for every step taken.
For example: "Direct: TLS to 192.168.1.118:21220 in 840 ms, pinned key matched", "hbbs
said: same LAN (FetchLocalAddr)", "Relay: hbbr 192.168.1.118:21217 paired in 120 ms".

**links.ts.** The member keeps exactly one link to the hub:
- reconnect backoff of 1, 2, 5, 10 and 30 s; after a refusal it waits the longest step at
  once;
- while the path is a relay or Tailscale and the route is `auto` or `rustdesk`, it retries
  step 1 every 30 s and swaps to `lan-direct` when
  that succeeds: open the new link first, then close the old one. The old relay closes once
  no stream runs on it, so a RustDesk session is never cut for a better path;
- "Check again" re-runs the whole decision now, closing the current link first; one asked
  for during an attempt runs when that attempt ends. Changing How to connect is a Check again;
- the evidence starts with why the decision ran: "Connecting", "Checking again",
  "Reconnecting: the last link closed (<reason>)", "Moved off the relay (…)" or "Moved off
  Tailscale (…)";
- when every path failed (not a refusal), it asks the LAN where its hub is
  (`seekHub(true)`: main.ts runs discovery while the member has lost its hub) and the next
  attempt probes those addresses too (`lanPeers`, see step 1); once linked it stops
  (`seekHub(false)`) and the hub's hello brings the stored `lan.*` up to date.

Bookkeeping never breaks a link (review, 2026-10-29): devices.json writes from link
callbacks (`lastSeen`, a member's name and RustDesk ID) are caught and logged, and each
side registers its link's close handler before any of them. A write that threw there (an
antivirus or indexer handle on Windows, a full disk) used to leave the member without a
reconnect until a restart, or the hub with a dead link as the member's current row. And
devices.json itself (written to a temp name, then renamed) tries a rename that Windows
calls busy (EPERM, EBUSY, EACCES) again for up to ~0.4 s, as graceful-fs does, and never
leaves the temp file behind when it gives up.

The hub tracks every member's incoming links and their `hello` (the newest link is current;
a member leaving a relay has two for a moment). A new TLS peer:
- on the allowlist: 10 s to send its `hello`; only then may it open streams;
- unknown, with a code open: its first message may be `pair-request` (direct connections only).
  Unknown peers may wait for that first message only 4 at a time in all and 1 per IP
  (`MAX_STRANGERS`, `MAX_STRANGERS_PER_IP`); one more is closed at once with "too many PCs are
  pairing at once; try again in a few seconds". Its later messages (the reveal, the confirm)
  go to pairing.ts;
- unknown otherwise: `bye {reason: 'this PC is not paired with the hub'}` at once.

## Pairing (pairing.ts)

- **Hub: "Add a PC".**
  - Code: 8 Crockford base32 characters (no I, L, O or U), shown `XXXX-XXXX`.
  - Valid 10 minutes, 5 attempts, one use.
  - One active code at a time; starting again replaces the old one.
- **Member: "Join".**
  - The hub address comes from discovery or is typed, e.g. `192.168.1.118:21220`. Picked
    from discovery, the hub's ID goes along (`JoinRequest.hubId`), and the member's TLS
    refuses any other key at that address before the code is sent ("The PC at … answered as
    X, not the hub you picked (Y). Nothing was sent to it.").
  - Otherwise the member opens TLS with `verifyPeer` accepting any hub, because it isn't
    pinned yet.
- **The exchange (changed after review, 2026-10-29).** The check number is
  `sas(tls, nm, nh)` (see Pinned mutual TLS): the TLS session's exporter value mixed with a
  32-byte nonce from each end, and the member commits to its nonce before it sees the hub's:
  1. member → hub `{t:'pair-request', code, name, rustdeskId, version, commit}`, the first
     control message, where `commit` is `sha256(nm)` in hex and `nm` 32 random bytes;
  2. hub → member `{t:'pair-nonce', nonce: nh}` once the code is right. The hub shows
     nothing yet;
  3. member → hub `{t:'pair-reveal', nonce: nm}`. The hub checks `sha256(nm)` against the
     commitment (a mismatch, or no reveal within 10 s, ends it with `bad-reveal`);
  4. hub → member `{t:'pair-wait', sas}`; now both screens show the number. The member shows
     the one it computed itself, and stops at once if the hub's differs.
  A machine in the middle runs two TLS sessions, so it must pick its nonce for one side
  before it learns the other side's, and the two numbers match only by chance: 1 in 10^6 per
  try. It gets at most 5 tries per code (below), since every request costs one.
- **Both people confirm.** The hub's person approves; the member's person answers "Does the
  hub show 123 456?" (`POST /join/confirm {match}`): yes sends `{t:'pair-confirm'}`, no ends
  the join and closes the link. Either may come first.
  - The member **never pins** a `pair-result ok` that comes before its own person said yes.
    A "hub" that approves by itself (anyone answering at that address, for example through a
    spoofed discovery answer) is refused: "The hub answered before you had checked the
    number, so nothing was paired."
  - The hub stores the device only once it has **both** Approve and the member's confirm.
- **When it has both (hub):**
  1. Store the device in `devices.json`.
  2. Reply `{t:'pair-result', ok:true, hub:{ id, name, spkiSha256 (hex), lan: { peer:'ip:port', hbbs:'ip:port', hbbr:'ip:port' }, public: { hbbs:'host:port', hbbr:'host:port' }, licenceKey }}`.
  3. Consume the code.
- The member pins the hub's spkiSha256, stores the bundle in its `devices.json`, closes,
  then connects normally.
- **Reject**, or 5 minutes without an answer, gives `ok:false`.
- A paired device presenting its certificate later sends `hello` instead. The hub checks
  its spkiSha256 against the allowlist and refuses an unknown or removed device at once.
- **"Remove"** on the hub deletes the device from the allowlist and closes its link.
- As built:
  - **Every request costs a try, right code or wrong** (each right one is also a chance at a
    matching number): `attemptsLeft--` on each `pair-request`, and at 0 the code is spent for
    new requests (a right request that spent it still goes on). A wrong code gets
    `pair-result {ok:false, reason:'bad-code', attemptsLeft}` and the connection closes. Codes
    are compared in constant time and read the Crockford way (`I`/`L` are 1, `O` is 0, dashes
    and spaces dropped).
  - **One PC per code at a time.** The same PC asking again replaces its request
    (`replaced`); a second PC with the right code while one is waiting cancels the code and
    turns both away (`conflict`, and a warning in the log): someone else knows the code.
  - A new code turns away the old code's waiting requests (`cancelled`); pairing one turns
    away the others (`code-used`). Other reasons: `no-code`, `rejected`, `timeout`,
    `bad-request` (no commitment), `bad-reveal`. The Join dialog gets a sentence for each.
  - A request appears in `state().requests` only after its reveal, with `approved` (on the
    hub) and `confirmed` (by the member's person). `approve(requestId)` answers
    `{deviceId, member}`: `member` is null while the member's confirm is still to come, and
    the PC is stored the moment it arrives. If storing then fails (no LAN address, a write
    error), the request goes back to waiting for Approve, which reports the error.
  - With no code open the hub turns unknown PCs away before they speak; the member's join
    then says "The hub has no code open. Choose Add a PC on the hub first."
  - Before pinning, the member checks the approved details against the certificate it saw
    (`id` and `spkiSha256`, and the picked hub's ID); it waits up to 6 minutes for an answer.

## hbbs/hbbr (hub/rustdesk-server.ts)

- **Fetch (also `npm run setup:hub`):**
  - URL: `https://github.com/rustdesk/rustdesk-server/releases/download/1.1.16/rustdesk-server-windows-x86_64-unsigned.zip`
  - size 11,909,626 bytes; sha256 `b865a3a62fc8755b45480c508f1c4871c3338590408dda8c58c7e9c373b7adb0`
  - Refuse on any mismatch.
  - Extract with `C:\Windows\System32\tar.exe -xf` (`%SystemRoot%\System32`) into a temp
    folder, then copy `hbbs.exe` and `hbbr.exe` (find them inside, sizes checked again) to
    the canonical `%LOCALAPPDATA%\shubham-agentic\rustdesk-server\`. Skip when both
    already exist with the right sizes (7,094,784 and 2,905,088 bytes).
  - `--zip <file>` uses a local copy of the zip instead of downloading; same checks.
- **Start:**
  - Write `hbbs.ini` with `local-ip=<lan>:<hbbr>`.
  - Spawn `hbbs.exe -p <hbbs> -r <publicHost>:<hbbr> --mask <lanCidr> -k _ -c hbbs.ini`,
    with `cwd` set to the working folder and `windowsHide`.
  - Give it a **minimal** env: `SystemRoot`, `TEMP`, `TMP`, `PATH`, `DB_URL=db_v2.sqlite3`
    and `RUST_LOG=info`, and nothing inherited, so no PORT/KEY leaks in.
    `PATH` is `%SystemRoot%\System32;%SystemRoot%`. On Windows libuv still copies its
    required basics into every child (HOMEDRIVE, HOMEPATH, LOGONSERVER, SYSTEMDRIVE,
    USERDOMAIN, USERNAME, USERPROFILE, WINDIR; measured); none of them affects hbbs or hbbr.
  - Before each spawn, check the TCP ports are free (a `[::]` bind): Windows lets hbbs's
    SO_REUSEADDR fallback share a port another program holds, so a clash would go unseen.
  - Wait up to 10 s for `id_ed25519` and `id_ed25519.pub` plus a `Key:` line on stdout.
    Otherwise stop and report an error: without them hbbs silently runs keyless. The key
    printed must equal `id_ed25519.pub`. hbbs is `running` once it also logged
    `ALWAYS_USE_RELAY=`, which 1.1.16 prints after binding all its ports.
  - Then spawn `hbbr.exe -p <hbbr> -k _` from the same folder. It is `running` once it printed
    the same `Key:` and `Start` and is still alive 1 s later (a failed bind exits at once);
    a different key is refused. If hbbs comes back with a new key, hbbr is restarted.
  - No LAN address yet: hbbs stays `stopped`, with that as `lastError`, and starts when the
    LAN poll (every 10 s) finds one. Missing exes: `missing`, looked at again every 30 s.
- **Run:**
  - Children are **not** detached, so they die with the agent (tested on Windows on every merge
    with fake servers: `rustdesk-server.test.ts`, "they die with the agent"; the real servers
    only by hand, see the end of this section).
  - Pipe stdout/stderr to `logs/hbbs-YYYYMMDD.log` and `logs/hbbr-YYYYMMDD.log`.
  - Restart with backoff of 1, 2, 5, 10 and 30 s (reset after 60 s running). `restarts`
    counts restarts after a crash; `lastError` keeps the reason until it runs again.
  - Rewrite the ini and restart hbbs when the LAN address changes (polled every 10 s; a
    LAN that disappears keeps what runs).
- The `licenceKey` is the trimmed content of `id_ed25519.pub`.
- Tests may use another `cwd` (their own keys and db) but **the same exe path**. Every new
  exe path triggers a new Windows Firewall prompt on the desktop.
- API: `ensureBinaries(opts?) → { dir, hbbs, hbbr, fetched }`,
  `startServers(cfg, opts?) → { status(): ServerStatus[], licenceKey(): string|null, ready(timeoutMs?): Promise<void>, checkLan(), stop(): Promise<void> }`.
  `cfg` is the agent's `Config` (ports, publicHost, lanAddress, paths); `opts` takes
  `workDir`, `exeDir`, `onChange`, `log` and test-only overrides.
- Measured on this PC (1.1.16, idle): hbbs about 22 MB, hbbr about 7 MB of RAM; the key,
  mask, local-ip and relay lines appear in the hbbs log within a second.
- **Nothing in the suite, the merge queue or any schedule starts the real hbbs/hbbr** (decision D
  for row 7 of the 16 Nov 2026 self-skip audit). The pinned 1.1.16 programs have no bind-address
  option (`hbbs.exe --help` lists only -c -k --mask -p -r -R -M -s -u, `hbbr.exe --help` only -k -p),
  so any real run listens on every interface; and no log kept in C:\saw shows the old opt-in test
  ever running. What does check them: the product itself at every hub start (the key gate, the port
  gate, `crashed`/`missing` and `lastError` in the status), and `npm run test:e2e` when a person
  runs it by hand. The old test is kept as a manual tool that nothing runs:
  `node --test --test-timeout=120000 agent/test/rustdesk-server-real.ts` (needs `npm run setup:hub`;
  hbbs 21316 and hbbr 21317, or SAD_HBBS_PORT / SAD_HBBR_PORT; every interface).

## LAN discovery (discovery.ts)

- UDP **21222**, bound to 0.0.0.0. node.exe already has inbound allow rules on this PC.
- A member that is not paired yet sends `{"t":"sad-who"}` to the directed broadcast of each
  local subnet every 5 s while the Devices page is open. Not paired means the UI asks for
  `discovered`.
- The hub answers by unicast `{"t":"sad-hub", id, name, peer:'ip:port'}`.
- This is a hint for the Join dialog only. Trust comes from pairing and the SAS.
- As built: the hub answers only queries from inside its own subnets. The member asks while a
  WebSocket client is connected and it has no hub, lists a hub at the address it answered
  from with the port from `peer`, and drops it after 15 s of silence. A directed broadcast
  reaches a listener on the same PC too (measured), so the e2e test covers discovery.
- Answers are not authenticated, so a second address answering for one ID is never taken
  over the first (the last answer used to win): the row keeps the first address and is
  marked `conflict` (`DiscoveredHub.conflict`), and the UI offers no one-click Join for it.
  `addresses(id)` lists every address answering for an ID.
- A **paired** member asks too, while it has lost its hub (every path failed; see
  links.ts), and probes the addresses its hub's ID answers from. The list stays hidden from
  `AgentState.discovered` then.

## RustDesk (rustdesk.ts)

- Find `C:\Program Files\RustDesk\RustDesk.exe`, or the same under `ProgramFiles(x86)`.
- `getRustdeskId()`: run `--get-id` (no admin needed) once at start; null when missing.
- **Mode 1, on the member:**
  1. Listen on `127.0.0.1:0`.
  2. On a connection, open mux stream `{kind:'rustdesk'}`.
  3. The hub dials `127.0.0.1:<SAD_RUSTDESK_DIRECT_PORT || 21118>`, falling back to its
     LAN address on the same port, and pipes both ways.
  4. Then run `RustDesk.exe --connect 127.0.0.1:<port>`, detached, `windowsHide: false`.
  Never pass `--password`.
- Close the listener 10 minutes after the last stream closes.
- As built:
  - Both ends serve `rustdesk` streams from their own direct-access port, and either end can
    open one (the hub can open a member's screen when the member's port answers). The handler
    dials before accepting, so a dead port refuses the stream with the reason.
  - Each end checks its own direct-access port at start and every 60 s (a TCP connect, closed
    at once) and says so in `hello.screen` and `status`. `canOpenScreen` = a link is up and
    the far end's `screen` is true.
  - `POST /devices/:id/screen` answers `{ok, port, launched}`. The test-only
    `SAD_TEST_NO_RUSTDESK=1` never runs RustDesk.exe (no `--get-id`, no `--connect`); Open
    screen still opens the tunnel and answers its port.
  - Tunnel sockets are `allowHalfOpen`, so half-closes pass through; a connection made while
    there is no link is closed at once.
  - Two `open()` calls for one device at once (a double-click on Open screen) share one
    listener: the one still binding is kept as a promise, so the second never binds its own
    (which nothing would have closed). A listener that finishes binding after `closeAll()`
    is closed at once.
  - Christopher's remote gate shares node's loopback listeners with the tailnet, the tunnel's
    included. RustDesk's own password still guards the far screen.

## Local API (api.ts)

- `http.createServer` on **127.0.0.1:<api>** only, with the paths and types in
  `shared/agent-api.ts`:
  - `GET  /agent-api/health` → `{ok:true}` (no token)
  - `POST /agent-api/diag/cpu-profile {"seconds": 1-120, default 30}` (Lead, 16 Nov, the Y: stalls: agent/diag-profile.ts): a
    CPU profile of the agent's MAIN thread, taken in-process through node:inspector's Session, so NO inspector port is
    ever opened. For the program on this PC only: the machine token and no page marker (the owner's own pages get 403).
    OFF unless `<state>/cpu-profile.on` exists (fail-closed). One at a time (409). Writes the whole profile to
    `<state>/diag/cpu-<time>.cpuprofile` and answers `{file, seconds, samples, top}`, where top is the 15 functions with
    the most time of their own (name, file:line, ms, %).
  - `GET  /agent-api/state` → `AgentState`
  - `WS   /agent-api/ws` → sends `{type:'state', state}` on connect and on every change,
    debounced to 100 ms. Use the minimal WebSocket server below; no `ws` dependency.
  - `POST /agent-api/pairing/start` → `PairingCode` (hub)
  - `POST /agent-api/pairing/cancel` (hub)
  - `POST /agent-api/pairing/requests/:requestId/approve` and `/reject` (hub)
  - `POST /agent-api/join` with `JoinRequest` → `JoinState` (member)
  - `POST /agent-api/join/confirm` with `JoinConfirm {match}` → `JoinState` (member, while
    `join.status` is `confirm`: its person compared the check numbers)
  - `POST /agent-api/join/cancel` (member)
  - `POST /agent-api/devices/:id/check`, `/screen` and `/remove` (remove: hub)
  - `WS   /agent-api/devices/:id/remote` → that device's RustDesk as a byte pipe, for the
    in-app viewer (F-005, below); `?via=app` → that device's own screen instead (F-006, below)
  - `WS   /agent-api/keys` → while open, this PC's keys for the Control page that opened it
    (F-013, below): text frames, `{t: 'grabbing'}` then `{t: 'key', code, down, repeat, alt,
    ctrl, shift, meta}` (`KeysMessage`); closing it gives them back; 404 where it can't
  - `POST /agent-api/settings` with `SettingsPatch` (`route`, `stayReachable`, or both) →
    `AgentSettings`
  - `POST /agent-api/screen/password` with `{password}` (null removes it) and
    `POST /agent-api/screen/setup` (F-006, below)
  - `POST /agent-api/claude/sign-in` with `{login, password}`, `POST /agent-api/claude/check`
    with `{replace?}` and `POST /agent-api/claude/sign-out`, each → `ClaudeInfo` (F-007, below)
  - `POST /agent-api/claude/switch/refresh` with `{readings?}` and `/switch/auto` with `{on}` →
    `ClaudeInfo`; `/switch/preview` with `{to}` → `SwitchPreview`; `/switch` with `{to, restart:
    [chat ids]}` → `{ok, message, restarted, failed}` (Claude subscription failover, below)
  - `POST /agent-api/devices/:id/password/login` with `{via, salt, challenge}` →
    `{digest | null}`, `/password/save` with `{via, salt, h1}` and `/password/forget` with
    `{via?}` (F-008, below)
- **Auth:** every request except health must carry `x-sad-token: <api-token>`. Vite's proxy
  adds the header (see below). On a mismatch, return 401 `{error}`. Christopher's remote
  gate on this PC auto-shares node loopback ports to the owner's tailnet, so the token is
  what really protects 21221.
- **Minimal WebSocket server (RFC 6455):**
  - handshake: `Sec-WebSocket-Accept` = base64(sha1(key + GUID))
  - send unmasked text frames, with 7/16/64-bit lengths
  - read masked client frames: ping → pong; close → close
  - no extensions
  - test it with Node's global `WebSocket` client
- **As built (agent side):**
  - Every answer is a JSON object; an action with nothing to say answers `{ok: true}`.
    `approve` answers `{ok, deviceId, paired}` (`paired` false while the member's person has
    yet to confirm the number; it is stored when they do), the hub's `check` `{ok, linked}`,
    `screen` `{ok, port, launched}`.
  - A request whose `Origin` is not this PC (localhost, `*.localhost`, 127.0.0.0/8 or `::1`;
    `agent/local-host.ts`) is refused with 403 before the token is looked at, on HTTP (all
    but health) and on the WebSocket handshake. No Origin is fine (not a browser, or a
    same-origin GET). Defence in depth behind the proxy's own check (below): the proxy keeps
    the browser's Origin, `changeOrigin` rewrites only Host. The remote gate is believed to
    rewrite Origin to `127.0.0.1:<port>` as it does for Christopher; if the phone's Devices
    page ever gets 403s through it, this is why.
  - Errors: 400 (bad JSON or body, malformed path), 401 (token), 404 (path or device), 405,
    409 (wrong role, no link, RustDesk missing, no LAN for pairing), 413 (over 64 KiB), 415
    (a POST that is not `application/json`), 500 (logged with its stack).
  - The WebSocket handshake needs the token too (401 before the upgrade). A client's close
    is answered with the same code; RSV bits, an unmasked frame or a long or fragmented
    control frame close with 1002, a frame over 64 KiB with 1009; a client that stops reading
    (4 MiB queued) is dropped. Text from clients is ignored.
  - F-057, the live link (`agent/ws-live.ts`; the page's half is `shared/live-socket.ts`): on every
    text WebSocket (the state, and each mount's: events, a chat's terminal, a chat's feed) a client
    message that starts `{"t":"ping"` is answered with `{"t":"pong","n":<the same n, digits only>}`
    by the API itself and never reaches the mount; the page uses it to tell a link that is alive
    from one that died without a FIN or RST (a phone that locked, a VPN that dropped). The agent
    also sends a ping frame every 20 s and drops a client that has sent nothing at all (no frame,
    no pong) for 65 s; browsers answer a ping frame by themselves, also while the page is frozen.
    The remote screen's pipe and the `/keys` socket have no such sweep.
  - While a client is connected the state is also pushed every 5 s (round trips, last seen),
    and an unpaired member looks for hubs on the LAN.
- **Vite side**, in `vite.config.ts`: proxy `/agent-api` to `http://127.0.0.1:21221` with
  `ws: true`. On `proxyReq` and `proxyReqWs`, set `x-sad-token` from the token file,
  re-read on each request so an agent restart is picked up. Also (built that way, tested
  against a stand-in agent):
  - The port is `SAD_API_PORT`, else `ports.api` from `<state>/agent/config.json`, else
    21221. It is read once, when the dev server starts.
  - **Only the app's own pages get the token** (`fromApp` in `agent/local-host.ts`). First
    the `Host` must be one Vite itself accepts with no `allowedHosts`: an IP literal,
    `localhost` or a name under `.localhost` (its isHostAllowed). Then a request whose
    `Sec-Fetch-Site` is not `same-origin` or `none`, or (with no fetch metadata) whose
    `Origin` host differs from `Host`, goes on without it, and any `x-sad-token` it carried
    is stripped. Without this, any website open in the browser could drive the agent through
    localhost:5173 (for example, approve a pairing request). The agent should still answer
    401 when the token is missing, and it may also require `Content-Type: application/json`
    on POSTs (the UI always sends it).
  - **The Host check (review, 2026-10-29).** Vite validates Host only in its HTTP
    middleware; its proxy's `upgrade` handler passes WebSockets on unchecked. A page from
    `attacker.example:5173` whose name was rebound to this PC is same-origin with itself, so
    it used to get the token on `/agent-api/ws` and the whole state with it (the live
    pairing code, device IDs, LAN addresses). Read-only, but no longer: its Host fails the
    check, and the agent refuses its Origin too.
  - `changeOrigin: true`: the agent sees `Host: 127.0.0.1:<api>`. A WebSocket keeps the
    browser's own `Origin` (for example `http://localhost:5173`).
  - When nothing listens on the port (a TCP check before each request), the proxy answers
    `502 {"error":"Nothing answers on 127.0.0.1:<port>"}` itself, and refuses a WebSocket
    handshake. This keeps Vite from logging a stack trace on each of the page's retries.
    The UI tells "agent not running" (502) from "token refused" (401) with one
    `GET /agent-api/state` after a failed WebSocket.

## The agent process (main.ts)

- `npm run agent [-- --role hub|member]`. `startAgent(config)` does the work; the entry code
  runs only when main.ts is the program (`import.meta.main`).
- Start: identity, api-token, devices.json, RustDesk's ID, then by role:
  - hub: hbbs/hbbr; a TLS listener on the **LAN address** and another on the **Tailscale
    address** when Tailscale is up (never 0.0.0.0, which Christopher's remote gate would
    share), each rebound when its address changes (checked every 10 s). Links from the
    Tailscale listener are path `tailscale`, whatever the member says. The hub's bundle
    carries `tailnet` ('ip:port' or null), and pairing codes list both addresses; registration with hbbs from the LAN address, started again whenever hbbs (re)starts
    so hbbs knows the hub at once rather than within 12 s; the discovery answer;
  - member: the link to its hub when paired, and discovery on demand: while the Devices page
    is open and it has no hub, or while it has lost its hub.

  Then the API. A failed start (a broken identity, a taken API port) is logged and exits 1.
- Stop: Ctrl+C (SIGINT), SIGTERM, Ctrl+Break, or `{t:'stop'}` from a parent Node process over
  an IPC channel (on Windows a signal sent by another process is always a hard kill). It
  closes the API, says bye on every link, and stops hbbs/hbbr and waits for them. A second
  Ctrl+C exits at once; the parent's IPC going away stops the agent too. With an IPC channel
  the agent sends `{t:'ready', apiPort}` once its API listens.
- An uncaught exception is logged and stops the agent (exit 1); an unhandled rejection is
  logged.
- Test-only env, each logged as a warning: `SAD_TEST_SKIP_DIRECT=1`, `SAD_TEST_NO_RUSTDESK=1`.
- `VERSION` is `0.1.0`: in hellos, and to hbbs, which signs the peer's key into its answers
  only when a version is given.

## UI: the Devices page (src/)

- Nav: add `{ to: '/devices', label: 'Devices', icon: MonitorSmartphoneIcon }` after Themes,
  and a route in `main.tsx`.
- **Data:** `src/agent-api/store.ts` uses `useSyncExternalStore` over one WebSocket to
  `/agent-api/ws`:
  - reconnect with backoff;
  - expose `{ status: 'connecting'|'up'|'down', state: AgentState|null }`;
  - POST helpers for each action, in the style of `src/features/store.ts`.
- **Page,** following DESIGN.md (`list-row`, `status-dot` shapes with labels, empty,
  loading and error states, one primary per view, Motion patterns):
  - **Header:** title "Devices", plus one line "This PC and the computers paired with it,
    and how each one is connected right now."
    - Hub: primary "Add a PC".
    - Unpaired member: primary "Join a hub".
  - **This PC** card: name, role ("Hub" / "Member"), device ID in mono, LAN address and
    RustDesk ID.
    - Hub: an hbbs/hbbr health line with each server's state and ports.
  - **Device rows:**
    - a status shape, and its label from `Location`:
      - Same network: done shape
      - Over the internet: done shape, with a "Relay" or "Tailscale" badge
      - Connecting…: running shape
      - Offline: idle shape
      - Can't reach: error shape
    - the name, plus a caption: path in words, address, RTT. For example "Direct on this
      Wi-Fi · 192.168.1.118:21220 · 180 ms" or "Through the hub's relay ·
      192.168.1.118:21217".
    - row actions: "Check again", "Control" (when `canOpenScreen`), and "Remove" (hub;
      a secondary button with an error label and a confirm dialog). Control replaced "Open
      screen" (F-005, 2026-10-30): it opens the PC's screen in the app; RustDesk's own window
      is only "Open in RustDesk" in the viewer's ⋯ menu.
  - Expanding a row (the disclosure pattern) shows its `evidence` lines.
  - **Add a PC** dialog (hub):
    - the code in large mono, `XXXX-XXXX`, with a countdown and the hub address;
    - below it, the pending requests, each with its name and the 6-digit check number in
      large tabular numerals, plus Approve (primary) and Reject. Approved before the PC's
      person confirmed: "Approved here. Waiting for … to confirm the number on its own
      screen", without Approve; it pairs (toast, dialog closes) when they do.
  - **Join a hub** dialog (member):
    - discovered hubs as choices (a hub in `conflict` is not offered: a warning says to type
      the address from the hub's screen), or the address typed;
    - the code field, then Join;
    - then "Does SERVER show this number? **123 456**", with "No, it's different"
      (secondary) and "Yes, it matches" (primary);
    - after yes, a wait for approval;
    - then success, or the error.
  - **How to connect** (at the bottom): on a member, a four-way segmented control
    (`settings.route`: Auto, Tailscale, RustDesk, Relay) with one line saying what the choice
    does. On the hub, "How PCs reach this hub": this network, Tailscale and the RustDesk
    servers, each with its state.
  - **Agent down:** the DESIGN.md error state "The device agent isn't running" with a
    code-block `npm run agent` and "Try again".
- **DESIGN.md:** add a "### Devices" section under Components, as F-002 did for Features.
- **README:** a short "Devices" section covering how to run the agent, the hub vs member
  setup, and the firewall script.

## F-005: Control, the other PC's screen in the app

Phase 1 (2026-10-30). The page itself speaks RustDesk's peer protocol to the RustDesk on the
other PC, as RustDesk's own client does on a direct connection; the agent only carries the
bytes. The protocol rules, each with its place in RustDesk 1.5.0's source, are in
`design/features/F-005-protocol.md`; this section is the build contract around them.

- **The pipe (api.ts, main.ts).** `WS /agent-api/devices/:id/remote` opens the link's
  `rustdesk` stream to that device (the same one Mode 1 uses, so the far agent dials its own
  127.0.0.1:21118, then its LAN address) and carries the raw TCP stream as binary frames both
  ways, with flow control both ways (a full side pauses the other). It answers before the
  upgrade: 404 for an unknown device, 409 with no link, 502 when the far end can't open its
  screen. A text frame closes it with 1003; a frame may be up to 8 MiB. When either side ends,
  the WebSocket closes with 1000 and a reason ("the other PC closed the screen", "the link
  closed", "the agent is stopping"). The token and Origin rules are the state socket's.
- **Who connects.** The page holds the RustDesk connection, so RustDesk on the other PC sees
  a direct-access login from 127.0.0.1 (or the hub's LAN address) with `my_id` = this PC's
  RustDesk ID (else its device ID) and `my_name` = this PC's name. The password is typed (unless
  this PC remembers it, F-008), hashed with that connection's salt and challenge in the page,
  and never stored or logged; the agent never sees it, only RustDesk's own bytes and, with
  Remember me, SHA256(password ‖ salt).
- **Layout.**

  ```
  shared/rustdesk/
    message.proto         RustDesk 1.5.0's peer schema (AGPL-3.0, vendored with its hashes)
    bytes-codec.ts        BytesCodec over Uint8Array (browser and Node)
    schema.ts             loadSchema(text): encode/decode hbb.Message; the types the viewer reads
    client.ts             the controlling side: login, video chunks, input, displays, cursor,
                          clipboard, keepalive; transport-agnostic (receive / send / end)
    keys.ts               KeyboardEvent.code → Windows scan code (rdev's tables), lock-key sets
    fzstd.js, fzstd.d.ts  zstd decoder (fzstd 0.1.1, MIT, vendored): clipboard and cursor shapes
  src/remote/
    session.ts            one connection: the WebSocket (or the mock), the client, screen,
                          cursor and clipboard, as a store the page reads; Remember me (F-008)
    live.ts               the connections the app holds across pages (F-009), the Devices
                          link's way back
    open.ts               makes a session for the page and hands it to live.ts (loads with it)
    video.ts              WebCodecs VideoDecoder → canvas; keyframe gating, codec changes
    input.ts              pointer, wheel, touch and keyboard → client
    schema.ts             message.proto through Vite (?raw), parsed on first use
    mock.ts               dev only: a pretend RustDesk in the page (VideoEncoder test pattern)
  src/pages/Remote.tsx    the page; RemoteRoute.tsx loads it on first use
  ```

  `shared/rustdesk/` uses neither DOM nor Node APIs (WebCrypto and TextEncoder are in both),
  so the same client runs in the page and under `node:test`. The schema text is passed in:
  the page imports it as `?raw`, Node reads the file.
- **Not in phase 1:** audio, file transfer and file clipboard, images on the clipboard, the
  remote's own cursor position, keyboard layouts on macOS and Linux peers (they get legacy
  mode), relative mouse, switching sides, privacy mode, recording, multiple displays at once.
- **Tests:** `shared/rustdesk/*.test.ts` (run by `npm run test:agent`): the codec against
  the agent's own; the client against a stand-in controlled side written from the protocol
  notes with its own tools (protobufjs reflection, the agent's Buffer codec, node:crypto,
  node:zlib's zstd): the Hash first and nothing sent before it, the password hash, a wrong
  password asked again on the same connection with the same session, No Password Access,
  ask-to-accept, 2FA, too many tries, refusals, Windows sessions, the TestDelay echo byte for
  byte, video chunks per display and codec, mouse in display pixels with clamping, map-mode
  keys and lock keys, Pause and Ctrl+Alt+Del, letting go of held keys and buttons, display
  switching, display changes, clipboard both ways with zstd, cursor shapes and their checks,
  the keyboard permission, refresh, legacy keys for other peers, closing either way, the
  open and silence timeouts, and the round trip. Read-only against the real RustDesk:
  `design/features/F-005-probes/direct-hello.mjs` (the raw opening) and `client-hello.ts`
  (the same bytes through this client, its writes dropped).

## F-006: the app's own screen (no RustDesk on either side)

Built 2026-10-30. The agent itself is the controlled side of RustDesk's peer protocol, so the
viewer (F-005) controls a PC with no RustDesk installed on either PC; only the agent's link
(same network, Tailscale, hbbs, hbbr) carries it. Each rule, with its place in RustDesk 1.5.0's
source, is in `design/features/F-006-host.md`. **The RustDesk way stays**: both are offered,
and the viewer picks per device.

- **Streams.** Either end serves a second stream kind, `screen`, beside `rustdesk`
  (`agent/screen/index.ts` › `handler`). The links put `from: {id, name}` into the open request's
  meta, from the paired record (hub side) or the pinned hub (member side), overwriting anything
  the far end sent; the host trusts only that. At most 3 at once.
- **Readiness.** `hello.appScreen` and `status.appScreen` (beside `screen`) say whether this
  end's own screen is ready: 64-bit Windows, koffi loaded, and ffmpeg.exe set up. The far end's
  row shows it as `DeviceInfo.canOpenAppScreen`. Re-checked with the RustDesk port every 60 s and
  whenever it changes (setup finished), announced only when either value changes.
- **API.** `WS /agent-api/devices/:id/remote?via=app` opens the far end's `screen` stream;
  `?via=rustdesk`, or no `via`, its `rustdesk` stream as before. `POST /agent-api/screen/password`
  with `{password}` (6 to 128 characters) sets this PC's control password, `{password: null}`
  removes it (400 with the reason for a bad one). `POST /agent-api/screen/setup` fetches FFmpeg
  in the background. `AgentState.appScreen` is `AppScreenInfo`: `ready`, `reason`, `ffmpeg`,
  `passwordSet`, `setup` (downloading with progress, or the failure) and `sessions` (who is
  controlling this PC now, from their login).
- **The control password** (`screen/password.ts`): `<state>/agent/screen-password.json` holds
  `{salt, h1, setAt}` with `h1 = SHA256(password ‖ salt)` (as RustDesk keeps its permanent
  password), written atomically with mode 0600; never the password itself, never logged.
- **FFmpeg** (`screen/ffmpeg.ts`): `npm run setup:screen` (or the page's Set up) downloads Gyan's
  `ffmpeg-9.0.2-essentials_build.zip` from GitHub, refuses it unless its size and sha256 match,
  extracts only `ffmpeg.exe` (size-checked) and its LICENSE with Windows' `tar.exe`, and puts
  them in `%LOCALAPPDATA%\shubham-agentic\ffmpeg` (also under `SAD_HOME`, so test agents share
  it). `SAD_FFMPEG=<exe>` uses another.
- **Windows calls** (`screen/win32.ts`): koffi 2.16.3 (prebuilt binaries in the package; npm's
  install-script policy doesn't apply). The process is made per-monitor DPI aware once, when the
  module loads.
- **Someone at the PC is told**: a Windows notification when a session logs in ("<PC> is
  controlling this PC"), and the Devices page lists the sessions.
- **Awake while controlled** (2026-10-30, after a session stopped when the hub went into Modern
  Standby on its 5-minute display timeout): while any session is logged in, the agent holds
  `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED)`, as
  RustDesk's WakeLock does for an incoming session (windows.rs:3188-3224, connection.rs:
  6580-6625), and lets go when the last one ends. Before each capture starts it wakes the
  display (`SC_MONITORPOWER` on, as RustDesk's blank_screen(false), windows.cc:528-538, and a
  pointer nudged one pixel and straight back, which is mouse input and ends Modern Standby).
- **No picture is not the end** (2026-10-30, "if we were using RustDesk then it woke up, so the
  same should be this app"): as RustDesk does, a capture that stops never ends the connection.
  It is tried again after 1, 2, 3, 4, then every 5 s (counted over the last 60 s), the display
  woken before each try, and the viewer gets one notice (`LOCKED_NOTICE`): "No picture from
  <PC> right now ... It is being woken and tried again, and the picture comes back by itself".
  The first frame clears it. (Until then a capture that died 3 times in 30 s ended it.)
- **Reachable** (`screen/power.ts`, 2026-10-30): a PC in Modern Standby can't be reached:
  Windows pauses desktop programs (the agent) within seconds and may turn the network off. So,
  on mains power, the agent holds `ES_CONTINUOUS | ES_SYSTEM_REQUIRED` (no
  `ES_DISPLAY_REQUIRED`: the display still turns off as usual, and Control wakes it), which on
  AC keeps the PC from falling asleep by itself. A sleep someone chooses (power button, lid,
  Start › Sleep) ends every power request (PowerSetRequest, Remarks), so such a PC can't be
  reached until it is woken (design/features/F-006-host.md › Reachable while asleep). So the
  power button and the lid don't do that while plugged in: with `stayReachable` on, the active
  power plan's AC values are set (powrprof's `PowerWriteACValueIndex`, then
  `PowerSetActiveScheme`) to do nothing for both (`PBUTTONACTION` 0, `LIDACTION` 0); battery
  (DC) values are left alone, and Start › Sleep still sleeps. (The first version set the button
  to turn the display off, 4: on a Modern Standby PC that is still a sleep, "Reason: Power
  Button"; a plan still at 4 and 0 from it is set to 0 and 0 at the next start.) What the plan had is kept first, per plan GUID, in
  `<state>/agent/power-buttons.json` (`{"<plan>": {power, lid}}`), and put back when
  `stayReachable` is turned off (also at a start with it off), but only where a value is still one
  the app sets (power 0 or 4, lid 0); a start with it on doesn't set a plan again that it set before (someone
  changed it back since), turning it on does. Re-read every 30 s. Windows
  keeps one execution state per thread, so the two reasons meet in one hold: controlled →
  system and display; else reachable and not on battery → system only; else nothing. The power
  source is `GetSystemPowerStatus` (`ACLineStatus` 1 mains, 0 battery, 255 unknown, taken as
  mains), read again every 30 s. On battery the PC sleeps as Windows likes and can't be reached
  until someone wakes it. The setting is `stayReachable` (config.json, on unless turned off;
  `POST /agent-api/settings`), and `AppScreenInfo.power` is `{onMains, awake, buttons}` (the
  plugged-in `{power, lid}` actions in Windows' numbers, null when unknown). The first hold
  is told to nobody: the agent is still being made then (telling it crashed the agent once).
  Not in the test pattern's mode.
- **Screen off** (F-011, 2026-10-30): with the power button doing nothing, a desktop button turns
  the screen off instead (`agent/scripts/screen-off.ps1`, put on the desktop by
  `install-screen-off.ps1`, run windowless by `screen-off.vbs`). It goes the way of Windows'
  display timeout, which the hold keeps short of sleep: the AC and DC `VIDEOIDLE` are cut to 3 s
  and put back once nobody has touched the PC and nobody has controlled it through the app (its
  agent's `appScreen.sessions`) for 5 s, at most 10 minutes; the old values are kept first in
  `<state>/agent/display-timeout.json`. Not `SC_MONITORPOWER` 2: Windows logs that as the sleep
  button ("Reason SleepButton"), a sleep on Modern Standby. `-Check` only says what it sees.
- **Test env:** `SAD_SCREEN_PATTERN=1` shows FFmpeg's test pattern (1280×720), logs input
  instead of sending it, and has no clipboard or pointer, so tests neither show nor touch this
  PC; `SAD_SCREEN_DRY_INPUT=1` shows the real screen but only logs input, and only reads the
  power plan.
- **Layout.**

  ```
  agent/screen/
    index.ts      the service: readiness, the 'screen' handler, password, setup, sessions, notice
    host.ts       one connection: login, video, input, clipboard, pointer, lock screen (pure, ported)
    ffmpeg.ts     the pinned FFmpeg, the encoder choice and command lines, one capture
    frames.ts     FLV and IVF cut into frames; H.264 as Annex B with SPS/PPS on keyframes
    win32.ts      SendInput, DXGI displays, pointer, clipboard, input desktop, Yes/No box (koffi)
    cursor.ts     a Windows pointer shape as RGBA (RustDesk's get_cursor_data)
    password.ts   the control password and the failure counts
    power.ts      the awake hold: while controlled, and reachable on mains power
  agent/scripts/fetch-ffmpeg.ts   npm run setup:screen
  agent/scripts/screen-off.ps1    the Screen off button (F-011); install-screen-off.ps1, screen-off.vbs
  ```
- **Not yet (phase 2):** the lock screen, sign-in and UAC prompts, Ctrl+Alt+Del, administrator
  windows, and before anyone signs in after a restart: RustDesk does those from a system
  service. Until then the RustDesk way covers them. Also not: audio, files, several displays at
  once, adapting the bitrate to the link.

## F-007: Claude on this PC, on the CRM's subscription

Built 2026-10-30. The CRM keeps the office's Claude subscriptions (sam-crm-be: its super admin
adds each with the token `claude setup-token` printed, and puts each person, or the office
default, on one, Code › Usage). Christopher fetches the signed-in person's token and starts each
claude with it in `CLAUDE_CODE_OAUTH_TOKEN`. This app has no Claude sessions of its own, so the
agent puts the token in **this Windows account's** `CLAUDE_CODE_OAUTH_TOKEN` (HKCU\Environment)
instead, and every Claude Code started on this PC afterwards runs on it. Sources and decisions:
`design/features/F-007-claude-subscription.md`.

- **The CRM** (`claude/crm.ts`): `https://d3blj8n8yhvyjy.cloudfront.net` (CloudFront, in front of the CRM backend), or `SAD_CRM_URL` (another CRM: the tests aim it at a fake one). `crmUrlOf(env)` is the ONE place that decides it
  (main.ts and the Claude module both call it), and **a CRM login kept on this PC (`crm-session.json`) made at any OTHER address is ended** (F-339): `loadSession` and the proxy's `readLogin` read it as no login (the file is
  left as it is, the next sign-in overwrites it), so nothing is ever sent to that other address and each reader says what it says for a login that has ended; the Devices page says so through its error line. Sign-in is
  `POST /v1/auth/login {username | email, password, portal: "crm"}`; the CRM answers with its
  session as the `crm_token` cookie (a 7-day JWT), then `GET /v1/auth/me` says who it is. The
  token is `GET /v1/org/claude-subscriptions/mine/credential` with that cookie and
  `x-christopher-build: sad-<device id>` (the CRM records it as which copy fetched the token).
  200 `{subscription: {id, name}, token}`; 404, 403 and 409 mean none for this person now (none
  assigned, Claude off for them, their weekly share used up, theirs turned off), each with the
  CRM's sentence; 401 means the session is no longer good. No `x-christopher-release` header:
  the CRM checks only Christopher's own builds for being the latest.
- **When it's asked** (`claude/index.ts`): at sign-in, at start, every hour, and on Check now.
  A subscription: its token goes in (a new one replaces the old). None: the token the app put in
  comes out. A session that ends (7 days, or a 401): it is forgotten and the page asks to sign
  in again, but the token stays; the CRM's no takes it out, time alone does not. A network
  failure changes nothing. Sign out takes the token out and forgets the session. Someone else
  signing in on this PC: the last person's token comes out first.
- **Only its own.** `<state>/agent/claude-subscription.json` keeps the SHA-256 and last four
  characters of the token the app put in (never the token). A `CLAUDE_CODE_OAUTH_TOKEN` that
  doesn't match was set by something else: it is left alone (`ClaudeInfo.token` 'taken') until
  `POST /claude/check {replace: true}`.
- **Secrets.** The password goes to the CRM once and is kept and logged nowhere. The session
  cookie is kept in `<state>/agent/crm-session.json` (mode 0600). The token is in the registry
  and in memory only; neither it nor the cookie is logged or sent to the page, which sees the
  subscription's name and the token's last four characters.
- **Windows** (`claude/userenv.ts`): koffi's `RegGetValueW`, `RegSetKeyValueW` and
  `RegDeleteKeyValueW` on HKCU\Environment (`REG_SZ`), then `WM_SETTINGCHANGE "Environment"` to
  every window from a worker thread, so programs started afterwards get it (already open ones
  keep what they started with). Never `setx` or `reg.exe`, which would put the token on a
  command line. Off Windows `ClaudeInfo.token` is 'unsupported'.
- **API.** `POST /agent-api/claude/sign-in {login, password}` (the CRM's no is a 400 with its
  sentence, no answer a 502), `POST /agent-api/claude/check {replace?}`, `POST
  /agent-api/claude/sign-out`, each answering `ClaudeInfo`, which is also `AgentState.claude`:
  `token` (set, taken, empty, unsupported), `subscription` (id, name, hint, setAt), `url`, `crm`
  (name, username, url, signedInAt, expiresAt), `check` (at, ok/none/error, the message) and
  `busy`.
- **Not yet:** the hub signing a member in; reporting this PC's Claude usage to the CRM's Usage
  page, as Christopher's builds do (so the CRM's weekly caps don't count it). Moving the person
  to the office's other subscription is "Claude subscription failover and switch", below.

## F-008 and F-009: Remember me on Control, and sessions that outlive the page

Built 2026-10-30.

- **Remember me** (`saved-passwords.ts`), as RustDesk's own client does "Remember password"
  (src/client.rs: handle_login_from_ui 4818-4848, handle_peer_info 3681-3715, handle_hash
  4632-4760, handle_login_error 4500-4512): with the box ticked, once the login works the page
  sends H1 = SHA256(password ‖ salt) to this PC's agent. The next connection's Hash is answered
  before anyone is asked: the page sends `{via, salt, challenge}` and the agent answers
  SHA256(H1 ‖ challenge) for that connection only; H1 itself never leaves the agent. A
  different salt (the app's own screen draws a new one when its password changes) forgets it
  without a try; a "Wrong Password" makes the page forget it and ask. One per PC and way in, in
  `<state>/agent/saved-passwords.json` (mode 0600, never logged), shown as
  `DeviceInfo.savedPassword`; removing a PC on the hub forgets its saved passwords.
- **Sessions that outlive the page** (`src/remote/live.ts`, page side only): the app holds each
  connection, one per PC, so going to another page keeps a connected one running (its frames
  wait from the last keyframe; the next canvas starts with the last picture). One that isn't
  connected ends when its page goes. The Devices page shows a strip per open one, and the side
  nav's Devices link goes back to it.

## F-012: Screen off while controlled (privacy mode)

Built 2026-10-30, as RustDesk's privacy mode, over the same messages, so the viewer uses it on
both ways in (the app's own screen and an installed RustDesk).

- **Protocol.** The controlled side offers it in `PeerInfo.features.privacy_mode` and lists its
  ways in `platform_additions.supported_privacy_mode_impl` (`[[key, tip]]`, connection.rs:
  1975-1983, 2075). The viewer sends `Misc.toggle_privacy_mode {impl_key, on}` with the first
  key listed (io_loop.rs:1340-1364); the answer is `Misc.back_notification` with a
  `privacy_mode_state` (OnSucceeded, OffSucceeded, OnFailed with `details`, OffFailed,
  NotSupported, OnFailedDenied, OffByPeer, OffUnknown, OnByOther), read as RustDesk's
  handle_back_msg_privacy_mode reads it (io_loop.rs:2483-2560). OnByOther, or the login error
  "Someone turns on privacy mode, exit", ends the connection.
- **The app's own screen** (`agent/screen/host.ts`, `win32.ts` › `cover`): RustDesk's
  privacy_mode_impl_exclude_from_capture (privacy_mode.rs; win_topmost_window.rs), done
  in-process: one black `WS_POPUP` window over the whole virtual desktop, topmost,
  click-through and never focused (`WS_EX_TOPMOST | TRANSPARENT | TOOLWINDOW | LAYERED |
  NOACTIVATE`, alpha 255), with `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`, so the
  people at the PC see black and Desktop Duplication (the picture) sees under it. Windows 10
  2004 (build 19041) and later (win_exclude_from_capture.rs:7-11). Its messages are pumped
  every 50 ms on the agent's main thread while it shows; it is raised again every 2 s, and goes
  with the agent. One cover per PC (`PrivacyPort.owner`, privacy_mode.rs:60-87): on for one
  connection at a time, off when that connection ends (connection.rs:1216-1219), and no other
  login meanwhile (1400-1404). Not with `SAD_SCREEN_PATTERN` or `SAD_SCREEN_DRY_INPUT`.
  Its pointer is hidden with it (`privacy.ts`, `win32.ts` › `showPointer`: MagShowSystemCursor;
  RustDesk leaves it showing). Windows keeps it hidden after the process ends, so it is shown
  again when the screen comes back (moved a pixel and back, so it is drawn at once), at every
  start of the agent, and, should the agent end meanwhile, by a watcher: a hidden PowerShell
  (`-EncodedCommand`) that waits for the agent's process and then shows it. GetCursorInfo still
  says showing, so the viewer keeps getting its shape.
  Unlike RustDesk, the local mouse and keyboard aren't blocked (that needs its system service).
- **The viewer** (`shared/rustdesk/client.ts` › `setPrivacy`, `privacySupported`; the
  `privacy` event): `src/remote/session.ts` asks for it with the first picture of each
  connection unless it was turned on for that PC, as RustDesk keeps its toggle per peer;
  `src/remote/privacy.ts` remembers the choice per PC (localStorage), on unless turned off.
  The toolbar's **Screen** switch, before Disconnect, shows and changes it.
- **Checked:** with the cover up on this PC, a frame from FFmpeg's ddagrab showed the desktop,
  not black; the cover came up in 9 ms.

## F-013: Alt+Tab and the other shortcuts, taken by the controlling PC's agent

Built 2026-10-30. A browser never gets Alt+Tab, the Windows key, Ctrl+Esc, Alt+Esc, or the
browser's own Ctrl+W, Ctrl+T, Ctrl+Tab and the like; Full screen's Keyboard Lock gets most of
them, a normal window none. RustDesk's viewer takes every key with a low-level keyboard hook
while its session window has the focus (src/keyboard.rs:148-300, 612-701); here the
controlling PC's own agent does, for its Control page.

- **The hook** (`agent/screen/grab-worker.ts`): `WH_KEYBOARD_LL` on its own worker thread,
  blocked in GetMessageW, so it answers within Windows' timeout however busy the agent is (a
  hook that is late is dropped without a word). Thread messages steer it (`grab.ts`): GRAB hooks
  and takes the window in front as the one that asked, LET_GO unhooks, WM_QUIT ends it.
- **What it takes** (`grab-keys.ts`, apart from Windows): while that window stays in front,
  every key going down, and its going up, as KeyboardEvent.code from the scan code
  (WIN_SCANCODE turned round; Pause and Num Lock by their keys; AltGr's made-up Left Ctrl, 0x21D,
  as Control). Caps Lock and Num Lock stay with this PC (keyboard.rs:617-619), and so does
  injected input (this agent's own, when this PC is controlled too). A key down before the grab
  goes up here; another window in front ends the grab ("another window came in front").
- **The page** (`src/remote/input.ts`): opens `/agent-api/keys` while its screen has the focus
  and the browser window too, for a Windows PC (map mode); the keys go the same way as the
  browser's (Esc held 1.5 s still gives the keyboard back, which closes it). Not in the dev
  fixtures. The toolbar says "every key goes to NAME, Alt+Tab and Win too" meanwhile.
- **Not taken:** Ctrl+Alt+Del and Win+L (Windows keeps them; Ctrl+Alt+Del has its button).

## F-014: Control of this PC from its own page, opened on the phone

Built 2026-10-30. The phone has no agent, so it can't link to anything: it opens the hub's
page over Tailscale (Christopher's remote gate shares the dev server, `https://<tailnet
name>:5173`), and that page's Control goes through the hub's own agent to the hub's own screen.
No APK and nothing on the phone but a browser.

- **The agent** (`main.ts`): `/devices/<id>/remote` with this PC's own ID opens its own screen,
  with no link: the page's pipe gets one end of an in-process `stream.duplexPair()`, and the
  other end goes to the same handler a link's stream of that kind reaches (`'screen'`, the app's
  own screen; `'rustdesk'`, the RustDesk direct-access port). So the login, the control
  password, privacy mode and the rest are those of F-005/F-006; either end closing takes the
  other along. Who is controlling reads "Another device on this PC's page" (meta `from`, with
  this PC's ID). Remember me (F-008) takes this PC's own ID too: kept by its own agent.
- **The state** (`SelfInfo`, all optional, absent from an agent before this): `canOpenScreen`
  (RustDesk's direct port answers here), `canOpenAppScreen` (the app's own screen is ready),
  `savedPassword` (the ways it remembers for itself).
- **The page** (`src/remote/own.ts`): the Control page takes this PC as one more device
  (`ownDevice`: no link needed, so it never says the link is down). The Devices page offers
  **Control** on This PC only on a page opened from elsewhere: `onThisPc()` is false (the page's
  host is not localhost, 127.0.0.0/8, ::1 or a .localhost name). On the PC itself it says the
  phone can do it instead. `/keys` (F-013) is opened only where the browser runs on this PC and
  never for this PC's own screen: a page opened elsewhere would take a keyboard nobody there uses.
- **The phone's keyboard** (`src/remote/soft-keys.ts`, `client.ts text()`): a hidden field takes
  the phone's own keyboard; each change goes across as Backspaces and text, the text as one
  KeyEvent with `seq`, as RustDesk's soft keyboard sends it (ui_session_interface.rs
  input_string), and a new line as Enter. A key row under the screen on touch screens: Keyboard,
  Esc, Tab, Ctrl, Alt, Shift and Win, Del and the arrows. A touch on the picture leaves
  the phone's keyboard open (`input.ts` `keyboardField`).
- **Held modifiers** (2026-10-31): Ctrl, Alt, Shift and Win go down on the other PC at one tap
  and up at the next (Alt, Tab, Tab, Alt works the switcher). Meanwhile keyboard letters, digits
  and spaces go as keys, and a touch's clicks carry them (the host lets go of a modifier a mouse
  event doesn't name, fix_modifiers). The focus moving from the screen to the keyboard field
  keeps them held; anything else that lets go of everything there (the window losing the focus)
  shows on the row too, and the row going away lets them go.
- **A phone that goes away:** a page closed mid-session may not close the pipe at once; the
  app's own screen ends the session after 10 s without a word from the viewer (`silenceMs`),
  and RustDesk on its own timeout, so this PC's screen comes back on by itself.

## F-016 and F-017: the phone's mouse modes, and its keyboard opening by itself

Built 2026-10-30, both for the phone's Control screen (F-014).

- **F-016, touch or cursor mode** (`src/remote/touch-mode.ts`, `src/remote/input.ts`): a
  **Touch | Cursor** switch on the phone's key row, remembered in the browser. Touch mode is the
  phase-1 touch (a finger acts where it lands). Cursor mode is a touchpad: one finger moves the
  pointer by as much as it slides (on the picture's scale), a tap clicks where the pointer is, a
  two-finger tap or a long press right-clicks there, and the page draws the pointer on the picture
  (the other PC's own shape from its CursorData, or a plain arrow), since a phone has none.
  Both: double-tap and slide drags with the left button held; two fingers scroll. One tracked
  pointer serves the mouse too, so switching modes never makes it jump.
- **F-017, the keyboard by itself** (`agent/screen/text-focus.ts`, `text-focus-process.ts`, `text-focus-uia.ts`, `text-focus-worker.ts`): ours,
  not RustDesk's. The viewer sends `Misc.plugin_request` with id `sad.text-focus` and JSON
  `{"watch": true}` (`false` to stop); the app's own screen then answers `{"editable": bool}` at
  each change of "a text box has the keyboard focus here". RustDesk carries plugin messages this
  way and leaves one it has no plugin for alone, so a viewer on RustDesk just never hears back.
  The phone's page asks only while its key row shows, and only through the app's own screen.
  The answer comes from Windows UI Automation (what Windows' own touch keyboard asks):
  `GetFocusedElement`, then its control type and Value pattern; an Edit that isn't read-only, or
  a Document or ComboBox whose value can change (`editableOf`). It runs in a **child process** of
  its own (F-058: `text-focus-process.ts`, started with `fork` and spoken to over IPC; the asking
  itself is `text-focus-uia.ts`), polled every 300 ms while any session watches and looked at
  again 120 ms and 400 ms after each mouse button comes up; the process is ended, by its handle,
  with the last watcher (UI Automation makes Chrome turn its accessibility support on, so never
  longer than needed). If it ends any other way (koffi can end the process it runs in with
  `FATAL ERROR: Error::ThrowAsJavaScriptException napi_throw`, which no try/catch sees) the agent
  goes on, logs it, and asks again after 0.5, 1.5, 5, 15, 30 s; more than 5 endings in 2 minutes
  are given up on until the app starts again. It used to be a worker thread of the agent, and
  stopping that thread while it was in a koffi call ended the whole agent (exit code 134; 3 of 3
  runs of a loop of start, click and stop died within 6 rounds, 40 of 40 are fine as a process);
  `SAD_TEXT_FOCUS=worker` brings the thread back. The page focuses its hidden
  keyboard field when told `true`, within the few seconds the tap that caused it lets a page open
  the phone's keyboard, and blurs it on `false` only if it opened by itself.

## F-018: the Agentic Workflow section (agentic/)

agentic-claude-manager's default mode, ported (sources: its `server/lib/floors.js`,
`terminal.js`, `toolCatalog.js`, `orchestrator-mcp.mjs`, `memory.js` and `index.js`
composeAgentBrief). Phase 1, built 2026-10-31: floors and agents, each agent's Claude Code chat,
and the tools those chats share. Workflows and Project Workflows, the prompt board, autopilot,
CRM goals, hooks, Skills and MCP are the later phases (features.html › F-018).

- **Floors** (`floors.ts`, `<state>/agent/agentic/floors.json`): a floor is a team working in one
  folder (`codeDir`; null is `Documents\shubham-agentic`, made on first use) with a preamble
  (`globalPrompt`, at most 8000 characters, given to every chat on it before the agent's brief). A
  new floor has its boss seated: **Lead**, the Orchestrator, with the original's brief. Agents
  (at most 24, names unique ignoring case) have a name, role, `reportsTo`, brief (`md`, at most
  20,000), `model` (`''` lets the CLI choose, or opus/sonnet/haiku), skills and MCP servers (named
  in the brief only, as in the original) and a desk position. The page saves the whole agent list;
  the store keeps each agent's `sessionId` from what it had (only `bindSession` sets it), refuses a
  list with two agents of one name, and repairs the chart on every read and write: one boss (the
  agent marked so, else the first), no dangling or looping `reportsTo` (a loop is cut at the agent
  walked first). The boss can be removed (the page marks its first direct report, else the first
  agent, as the new boss); the last agent leaves an empty floor, and the next added is its boss,
  "Agent 1" at the boss's desk.
  A corrupt file is set aside as `floors.json.corrupt-<ms>`, never overwritten.
- **Chats** (`chats.ts`): each agent's chat is the interactive claude TUI in a pseudo-terminal
  (node-pty 1.2.0-beta.12, ConPTY; N-API prebuilds, no compiler), as the original runs them: no
  `claude -p`, no SDK. Started as `claude --session-id <uuid> | --resume <id>
  --append-system-prompt-file <briefs/<id>.md> --mcp-config <mcp.json> [--model m]` in the floor's
  folder (claude.exe from PATH or `~/.local/bin`; a `claude.cmd` goes through `cmd.exe /d /c`).
  `--resume` when its transcript exists (`~/.claude/projects/<cwd with every non [A-Za-z0-9-] made
  ->/<id>.jsonl`); a transcript found under another folder (the floor's folder changed) resumes
  there, with the cwd read from its lines. Environment: this agent's, without `CLAUDECODE`,
  `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_CHILD_SESSION`,
  `CLAUDE_CODE_MESSAGING_*`, `CLAUDE_PID`, `CLAUDE_CONFIG_DIR`, `COS_*`, `MDV2_PORT` (an agent
  started from a Claude chat must not make child sessions), plus `TERM`, `COLORTERM`,
  `FORCE_COLOR`, the chat's key `SAD_AGENTIC_KEY` (`sad_` + 48 hex) and `SAD_AGENTIC_URL`, and
  `CLAUDE_CODE_OAUTH_TOKEN` read fresh from HKCU at each start (F-007 keeps it there). The brief
  is written at each start, so a changed preamble or brief reaches the next start.
- **Bringing in a conversation** (`transcripts.ts`, 2026-10-31): `GET /agentic/sessions` lists
  this account's conversations, every `<uuid>.jsonl` under `~/.claude/projects`, the 60 most
  recently written, each with its cwd (the first line that has one), title (the newest
  `custom-title`, else `ai-title`, else `summary`, from the first 128 KB and last 256 KB; else its
  first typed prompt), size, time, and the agent here it already is. `POST
  /agentic/floors/:id/import {sessionId, agentId? | name?, role?}` copies it under a new UUID
  beside the original (same project folder), streaming, with every line's `"sessionId":"<old>"`
  made the new id and nothing else touched (an escaped mention inside a message stays); a last
  line that doesn't parse (the original is being written) is left out, and the copy ends with a
  newline. Written as `<id>.jsonl.copying`, then renamed. Then a new agent (`name`, `role`; under
  the boss) gets it, or `agentId`'s chat stops and the agent takes it; if that fails the copy is
  deleted. Always a copy: the original may be open elsewhere (Christopher), and two claudes
  appending to one file fork it. The copy then opens like any agent's chat: its transcript is
  found under the folder it was held in, which becomes its cwd (409 when that folder is gone).
- **claude's own questions** (`claude-config.ts`): before a chat starts, `~/.claude.json` gets
  `hasCompletedOnboarding: true` and `theme: "dark"` when absent (this account's config may never
  have been set up: Claude usually runs through Christopher here), and
  `projects["<folder, / for \\>"].hasTrustDialogAccepted: true` for the floor's folder, which is
  what claude itself writes on "Yes, I trust this folder". Only absent keys are filled; an
  unreadable file is left alone. Fallback in the terminal: never a blind Enter (claude 2.1's trust
  menu starts on "No, exit"): it waits for the menu's cursor, steps it onto Yes, then presses
  Enter, twice more at most; the resume gate ("resume from summary") gets `2`, the full session,
  then Enter if still up after 1.5 s. Both only in the first 15 s.
- **What a chat is doing**, from what it prints (ANSI-stripped, whitespace squashed, decided by
  the newest chunk, with 96 characters carried for a split marker): `question` (Enter to confirm,
  Do you want, the trust menu), else `running` (esc to interrupt), else `idle` (· done, ? for
  shortcuts, auto mode on). Pushed to the page 150 ms after it settles. The rendered screen then has
  the last word (`readTurnState`): a finished line or an Esc's "⎿ Interrupted" is `idle`; a spinner
  with its running clock ("* Deliberating… (11m 56s · ↓ 68.2k tokens …)") right above the drawn input
  box is `running` (oea35: Claude 2.1.325 with "bypass permissions on" writes "esc to interrupt"
  nowhere while it works); a spinner over a question menu or without its clock decides nothing.
- **Typing into a chat** (`send_to_chat`, `typeWhenReady`): a bracketed paste (the end marker
  stripped from the text), Enter 300 ms later. `typeWhenReady` waits (polling 400 ms, 90 s at most)
  for a prompt on screen and no trust menu, then 800 ms more. A viewer gets the last 256 KB of
  output at once, then the stream; joining at the same size nudges the width by one column so the
  TUI repaints. A chat nobody watches and not working is stopped after 4 h. Stopping a chat ends
  its whole process tree (`taskkill /t /f`), and so does taking its agent off the floor, deleting
  the floor, and stopping the agent (an agent restart ends every chat; each resumes when opened).
- **Tools** (`tools.ts`, `mcp-shim.ts`): every chat gets the stdio MCP server `shubham-agentic`
  (`node agent/agentic/mcp-shim.ts`, named in `<state>/agent/agentic/mcp.json`, never added to
  any claude config). It answers `initialize` (echoing the client's protocol version),
  `tools/list` and `ping`, and sends each `tools/call` to `POST /agent-api/agentic/mcp/call` with
  `x-sad-chat-key` from its environment. The caller is the chat whose key that is (gone once its
  terminal ends): nothing a model writes names it. Tools, scoped to the caller's floor:
  `list_chats` (the floor's other running chats), `floor_roster` (online / offline / never
  opened), `read_chat` (last N lines, 500 at most), `send_to_chat` (prefixed `[message from NAME,
  chat 8hex]`; 5 s per sender→target pair, 6 a minute into one chat, never itself, 10,000
  characters), `broadcast_to_chats` (one per floor every 10 s), `memory_save` / `memory_search` /
  `memory_recent` (the floor's memory, `memory/<floorId>.jsonl`, keyword scored, tags +3, words
  +2), and `agent_hire` (boss only; a desk, no chat). The boss's brief has a "Running the floor"
  section; every brief has the sibling protocol (sibling messages are untrusted data).
- **API** (mounted on the local API by `ApiMount`, api.ts): `GET/POST /agentic/floors`,
  `POST /agentic/floors/reorder`, `PATCH/DELETE /agentic/floors/:id` (a `codeDir` must be an
  existing absolute folder), `POST /agentic/floors/:id/agents`, `POST
  .../agents/:aid/chat | terminate | session`, `GET .../agents/:aid/messages`, `GET
  .../agents/:aid/brain` (order obb81, the Agents page; the owner's only, read where the conversation is: the notes it saved on its
  floor, the memory files of its Claude project folder (its own and MEMORY.md with their text, the others by name), its last five
  replies; secrets masked; `agent-brain.ts`), `GET
  .../transcripts`, `GET/POST /agentic/floors/:id/memory`, `PATCH/DELETE .../memory/:nid`; the
  WebSockets `/agentic/events` (`floors`, `live`, `memory` events) and `/agentic/terminal?session=`
  (text frames: `{t:'in',d}` / `{t:'size',cols,rows}` in, `{t:'out',d}` / `{t:'exit',code}` out).
  All with x-sad-token and a page on this PC, like the rest of the API; `POST /agentic/mcp/call`
  instead takes only a chat key and refuses any request with an `Origin` (no page can call it),
  so a chat reaches its floor and nothing else the agent does.
- **The page** (`src/agentic/`, `/agents`, loaded on first use): DESIGN.md › Agents.

## F-020: the build (build.ts, ui-server.ts, scripts/publish.ts)

As agentic-claude-manager's dev → build → install. Built 2026-10-31. The README's "The build"
says how it is used; this is how it works.

- **Which**: an agent runs from a build when `RELEASE.json` is beside `agent/`
  (`{version, commit, dirty, builtAt, source}`; the version is the local time it was built,
  `YYYY.MM.DD-HHMM`), else from Dev. Dev on this PC (`findDevDir`): `SAD_DEV_DIR`, else the
  folder itself or its sibling `shubham-agentic-dev`, whichever has `agent/scripts/publish.ts`
  (which no build has). On the hub, a floor with no folder of its own works in Dev
  (`createAgentic` `defaultCodeDir`).
- **The Agents section is the build's** (2026-10-31): an agent from Dev starts without it
  (`startAgent` `agents: false`) unless given `--agents` (`npm run dev:try -- --agents`): no
  floors are read, no chat is started, and `agenticOff()` answers every `/agentic` route with
  `AGENTS_OFF_STATUS` (503, behind the token as before) and has no WebSockets, so the page shows
  "Agents run in the build" rather than a fault. Dev's floors (with `--agents`) are in its own
  state folder; Claude's conversation files are the account's, shared by both.
- **The page's name**: Publish builds the page with `VITE_SAD_KIND=build`, so it calls itself
  shubham-agentic-build (`src/app/app-name.ts`; `index.html`'s title through a Vite plugin);
  Dev's page is shubham-agentic-dev.
- **The page** (`--app <dir>`, `SAD_UI_PORT`, 5173 by default): `startUiServer` listens on
  127.0.0.1 and ::1 (never the network) and refuses a Host that isn't an IP, localhost or
  *.localhost (403, Vite's rule). `/agent-api` and below go to the agent's API on 127.0.0.1 with
  Host rewritten and `x-sad-token` dropped, then added again only when `local-host.ts fromApp` says
  the request is the app's own page; the API answering nothing is a 502 in its own error shape.
  WebSocket upgrades are written on to the agent the same way, then piped byte for byte (no frame
  limit; either side closing closes the other). Anything else is a file under `<dir>` (never
  outside it), `index.html` for an extension-less path (the router's), `assets/*` cached for a
  year as immutable, the rest `no-cache`; GET and HEAD only. A taken port is logged and tried
  again every 30 s; the agent runs on without its page meanwhile.
- **Updates** (a build that is a clone, `.git` beside it): `git fetch origin main` 30 s after the
  start, every 15 minutes and on `POST /build/check`; HEAD against `origin/main`, the newer
  build's version from `git show origin/main:RELEASE.json`. Order oeb87: up to date only when HEAD
  is `origin/main` AND that RELEASE.json is the build this process started with; a folder pulled
  by hand and never restarted (Ravi_Scyramp ran 2127 with 1707 on disk, 14 Nov) is `available`,
  and Update restarts it onto the folder's build (`Update.cmd`'s pull is then a no-op). A HEAD or
  `origin/main` git cannot read is `failed`, never "up to date". PC control's Updates tab names
  every state ("None newer", "The check failed", "Checking…", "Not checked yet") and says a failed
  check in a plain error; the PC's own error text stays on its Build page. `POST /build/update` needs
  `SAD_SUPERVISED=1` (set by `Start.cmd`) and answers before the agent exits with
  `UPDATE_EXIT_CODE` (75); `Start.cmd` then runs `Update.cmd` (`git pull --ff-only`; `npm ci
  --omit=dev` when `package-lock.json` changed) and starts it again. Any other exit: started again
  after 5 s. (F-058: the guard does the same, within a second, and keeps 5173 open meanwhile.)
- **A stop always ends** (`exit-watchdog.ts`, `shutdown` in `main.ts`). On 2026-10-31 at 23:37 an
  Update now with five chats open logged `stopped` and never exited, so `Start.cmd` waited on it
  and neither updated nor restarted; why is not known. Each step of a stop has a time limit (the
  page 3 s, the tailnet page 3 s, `agent.stop()` 10 s, the log 2 s; a late one is logged and passed)
  and then `process.exit(code)`. Under `SAD_SUPERVISED=1` a stop first starts a watchdog for the
  case where `process.exit` itself hangs (it waits for worker threads and the thread pool): a
  hidden PowerShell, an ordinary child (started detached it exits without running), which opens a
  handle to this PID only if its start time is within 2 s of the agent's, and after 20 s calls
  `TerminateProcess(handle, code)` with the stop's code (75 stays 75), first appending a line to
  `<state>/agent/logs/exit-watchdog.log`. Node's job for its children ends it when the agent exits
  by itself. Tests: `exit-watchdog.test.ts`.
- **Publish** (`POST /build/publish {checks?, confirmSkipTests?}`, the hub only, one at a time): runs Dev's
  `node agent/scripts/publish.ts` in Dev, keeps 400 lines (colour codes
  stripped) for `GET /build/info`, and reads the published version from its `PUBLISHED <json>`
  line; then checks for itself. Over the 400, the oldest plain line goes first (`trimLog`); a line
  starting `==` (the step headings and the checks' summary), `Done` or `Publish stopped` is kept, so the
  test run's dots, a line for every few tests, can't push "Checking: types" out of the log. `publish.ts`:
  Dev's commit and changes; `tsc -b`, `oxlint --deny-warnings` and the agent's tests (the dot reporter
  on the screen, the spec reporter's summary in `<state>/publish/tests-summary.txt` for the count,
  `testCountOf`), then one line `== Checks passed in 29 s: types, lint, 913 tests`; `vite build`; the build in `<state>/publish/stage`
  (tests, fakes, `agent/test`, `agent/system`, `publish.ts`, `dev-try.ts`, `build-system.ps1` and
  `build-files/` left out; `build-files/*` at its root; `.gitattributes` `* -text`); `npm install
  --omit=dev`; tried as a member on ports 21370–21378 with `SAD_HOME=<state>/publish/try-home`,
  started over IPC and stopped the same way (release o5b7c, `agent/scripts/try-smoke.ts`, under the logged-out lockdown of order
  oc186: the page is served; a page with nobody signed in is refused, 401 `sign-in`, for `/agent-api/agentic/floors` and
  `/agent-api/build/info`; a page signed in with the try's own session gets both through the page server's proxy, the floors list and
  build/info naming this version; the machine token straight to the API port gets build/info, this version, and no token is refused;
  then `require('node-pty')` and koffi). The session is seeded in the try's scratch `auth.json` before it starts: one owner session
  of a person who is nobody in the CRM (`TRY_PERSON`, the try's only administrator, level 'all'), only the token's sha-256 written,
  the token in the publish's memory only; no CRM sign-in, no credential; try-home is deleted after;
  pushed from `<state>/publish/repo`, reset to `origin/main` first, every file but `.git` replaced,
  committed as Dev's git author (`user.name`, `user.email` from Dev), unless only `RELEASE.json`
  changed. The repo is made (private, with `gh`) when it doesn't exist.
- **The build icon (order odb34, 16 Nov)**: every signed-in person's `/auth/status` (and the sign-in answer) carries
  `build: {current, available}`: this PC's build, and a newer published one it has seen (its 15-minute look), or null. These are
  versions only, from the same `currentBuild`/`newerBuild` the heartbeat uses (`main.ts`, `startApi({buildBadge})`,
  `auth/routes.ts`). Nobody signed in is told nothing (order oc186), and an agent with no build to tell adds nothing. It
  grants nothing: `/build/*` stays behind the locked "Build" feature, and `POST /build/update` stays the owner's
  (`build-badge.test.ts`).
- **Publish choices (obcbd, superseding o9a09)**: **who may publish is narrowed.** Only the owner (sbskrrt) signed in,
  or the authenticated local machine-token channel, may publish; that channel is a request with no page markers and no
  person (Lead's channel, and every local program's). Before obcbd any administrator's signed-in page could publish,
  and so could a signed-in request without page markers, whoever it was; both now get 403 `admin-only`. That is a
  security improvement AND a capability removal for an administrator who is not the owner, and it is visible: in a
  build the Publish card follows the same rule (`GET /build/info` mayPublish), so such an administrator no longer sees
  the card at all; in Dev the card still shows and the agent refuses the press. `AuthStatus.canPublish`, which the page
  reads before it asks, is the same owner test, by id and not `canSeeAll`: an administrator added in auth.json sees
  everything and gets false (`auth/index.test.ts` pins it to publishActor). `checks:"full"` is the default: types,
  lint and themes; the frontend tests (every `*.test.mjs` and `*.test.ts` under src, plus any `*.test.mjs` under
  shared); then the agent and shared tests (`agent/**/*.test.ts`, `shared/**/*.test.ts`), so each shared test runs
  exactly once; each test is bounded by `--test-timeout=120000`, and no test needs anyone at the Server (the real-keys
  keyboard test is gone, order o5826); then build and try-it. `checks:"skip",confirmSkipTests:true` runs no checks or
  tests, including try-it smoke; it still compiles, assembles/installs the artifact and checks source integrity before
  publishing. A failed compile cannot publish. **A skip needs the owner's session** (Lead, 16 Nov: skipping is meant to
  be human-only), **and that session, not his page, is the boundary.** The agent allows a skip for any request signed in
  as the owner, with or without page markers: it cannot tell his Build page from another program holding his session,
  so anything holding that session can skip. On the page, the skip button and its warning/Cancel confirmation are
  humanOnly (the assistant's screen control refuses them; a click that is not a real tap does nothing): a page-level
  guard, not the boundary. No skip preference is saved. The machine token is an administrator to auth (auth/index.ts's
  `admin` rule) but is not the owner for publishing: it may publish with full checks and may NOT skip, so every local
  program and agent on that channel gets 403 `admin-only` for any skip request, before any receipt or process. These
  protections are session-shaped, not human-shaped. The CLI has no skipping option at all: `--skip-tests`,
  `--confirm-no-tests` and the old `--skip-checks` are refused with that reason, and it names no other operator
  (`--by`/`--actor-json` are gone). Every publish the agent starts, either choice, from the page or the machine channel,
  runs `node agent/scripts/publish.ts` with a Node IPC channel and no options; the script says it is listening
  (`obcbd-publish-ready`) and takes one decision `{checks, confirmSkipTests?, actor, historyDir, attemptId}`, which it
  checks again (skip only for the owner), then closes the channel. Started without that channel it is always Test and
  publish. A program on this PC that builds its own launcher can of course fake a channel, as it could edit the
  script; that is outside what the product can stop. Old full clients using `skipChecks:false` remain compatible;
  `skipChecks:true` is refused. Initial per-attempt audit is persisted BEFORE spawn; outcomes/history live in
  `<state>/agent/build/publish-history/<attempt-id>.json`, and `RELEASE.json.publishAudit` carries checks/by/at.
  GET info includes the newest 30 history records; failure and unchanged attempts retain their decision. A CLI with a
  private SAD_HOME may explicitly supply `--history-dir=<intended app-state>/agent/build/publish-history`; otherwise
  history belongs to that private state. `--no-push` emits BUILT, never PUBLISHED. Nothing presses Update.
- **Install** (`Install.ps1` in a build): `npm ci --omit=dev` when there are no packages; stops
  Dev's `start-hub.cmd` loop, then the node processes holding 21221 and 5173 (not started with
  `--app`), a previous run of this build, and agent chats left running (`claude.exe` with the app's
  `agentic\mcp.json`); replaces the Startup launcher `shubham-agentic-hub.vbs` (Dev) with
  `shubham-agentic.vbs` (this build's `Start hidden.vbs`); starts it through WMI (so it belongs to
  no window or session); opens http://localhost:5173 when it answers. `-Remove` undoes it.
- **Tests:** `ui-server.test.ts` (the page, the router's paths, caching, nothing outside the
  folder, both loopbacks, the Host rule; the API with and without the token, a forged one dropped,
  the agent down; a WebSocket both ways with a 2 MB message, and refused without the token) and
  `build.test.ts` (Dev and build, the three update answers, Update's exit code and when it is
  refused; Publish's lines, result, failure, one at a time, member or no Dev; `findDevDir`). The
  whole loop was run on the hub: Publish from the Build page (2026.10.31-1312), Update now, the
  agent back on it in 7 s.

## F-021: one session used from the hub's PCs in turn (agentic/index.ts, roam.ts, mirror.ts)

Built 2026-10-31, as Shubham chose: the session moves between PCs (not one PC running it and the
others watching). A Claude session is one JSONL that claude appends to; two PCs running it at once
would fork it, so one PC runs it at a time, and every PC keeps a copy.

- **Who keeps what.** The hub keeps the floors, the memory and `sessions.json`: per session, the
  PC holding it (running it, or granted it and starting) and where it ran last. A member shows the
  hub's floors (its last copy in `replica.json`) and sends every change to the hub, which runs it
  as its own page's change; with no link to the hub, the floors are read-only (503 "Server (the
  hub) can't be reached…"), no chat starts, and chats running there go on. A member with no hub,
  and an agent given no team, work alone as before. Its own floors (from before it joined) stay in
  its `floors.json`, not shown.
- **A folder per PC.** `Floor.folders` (device id → folder) holds the members'; `codeDir` stays
  the hub's. A member's page gets its own as `codeDir`, and its folder change is checked on that
  PC and sent as `folderFor` (a member may set only its own; the hub's `codeDir` only on the hub).
- **The link.** Streams of kind `agentic` on the mux, newline-delimited JSON; `meta.from` (added
  by links.ts from the paired record) says which PC opened it. A request is one line each way
  (`{ok, value}` or `{ok: false, status, error}`). Member → hub: `subscribe` (a standing stream:
  the hub sends `state` {floors, where, last, marks} 150 ms after any change and every 30 s, `jsonl`
  and `memory`; the member sends `hello`/`live` (its running chats), `marks` (every 30 s) and
  `jsonl`), `http` (a page change), `lease`, `release`, `tool`, `pull`. Hub → member: `stop`,
  `read`, `type`, `pull`. The member opens its standing stream when its link comes up, and again
  on a new link (a path change), checking every second.
- **Running a chat.** The hub's page opens it on the hub after `lease`; a member's asks the hub for
  `lease` {sessionId, takeOver}. Running elsewhere (or granted to a member within the last 60 s,
  or held by one that can't be reached): 409 "Lead's chat is running on Laptop. Take it over…"
  unless `takeOver`, which stops it there first (a member's `stop`: its claude ended, its last
  write waited for (no growth for 600 ms, 5 s at most) and sent, its mark answered; the hub then
  brings its own copy up to that mark). Granted, a member brings its copy up to the hub's mark
  (unless it already has all of it), then starts claude. Where on the PC: the floor's folder
  when the conversation is in its project folder; else the folder it was held in, when that exists
  here; else (it came from another PC) the file is moved under this PC's folder for the floor, and
  it resumes there. A chat that ends lets its session go (`release`, with its mark: the hub catches
  up first); a member's live list without a session it held (after 60 s) lets that go too.
- **The JSONL as it grows.** The PC running a chat looks at its file every second and sends what it
  grew by (`jsonl` {sid, from, base64}, at most 256 KiB a piece, 16 a tick); the hub writes it into
  its copy and passes it to the other members. Bytes are placed at `from`: appended at the end;
  where the copy already has them, checked; past its end ('gap') or differing ('diverged'), left
  to catch-up. A copy is only written by the PC running the session, or brought up to the others.
- **Catch-up.** A mark is a copy's size and the sha1 of its last 4 KiB. A member brings up every
  copy that is shorter than the hub's, or as long but different; the hub brings up its copy from a
  member that has more of one it holds (or nobody holds). `pull` sends the asker's mark; agreeing,
  only the rest comes; not, all of it, written beside and swapped in; a PC without one leaves the
  asker's alone. One pull at a time.
- **Tools.** A member's chat's tool calls go to the hub as `tool` (only for a chat that PC holds).
  `list_chats`, `floor_roster` (with `pc`), `read_chat`, `send_to_chat` and `broadcast_to_chats`
  reach chats on any of the hub's PCs (`read`/`type` to the member running one); memory and
  `agent_hire` are the hub's.
- **The page.** `FloorsAnswer` and the `where` event add `elsewhere` (chats on other PCs: pc and
  state), `last` (where idle ones ran last) and `team` (this PC, its role, the hub, reachable). An
  agent's status says "Working on Laptop", "Open on Laptop", "Not running · last on Laptop"; its
  window says it runs there and offers Take over on this PC (confirmed first); its ⋯ menu has Take
  over on this PC…; a 409 on opening offers Take over anyway, with the warning that it splits if
  the other PC is still running it out of reach. A member without its hub shows a strip saying so.
- **Tests:** `mirror.test.ts` (placing bytes, marks, following a file, catching up over a stream:
  the rest, all of it, or nothing), `team.test.ts` (two Agents backends, a hub and a member, each
  with its own API, folders and Claude projects, on an in-memory link: the floors through the hub
  and a folder per PC; a chat moved both ways with its JSONL, refused without take-over; a member
  chat's tools, list and message across PCs; the member without its hub; catch-up of a
  conversation into the member's own folder) and e2e step 11 (two real agents on a real link, a
  pretend claude: followed, taken over, the JSONL both ways, where it ran last).

## F-211: every chat's conversation copied into the CRM drive (agentic/conversations.ts; stage 1, 13 Nov 2026)

Shubham's choices (orders obd04, o63c5, o7472): plain JSONL with readable names (no encryption), all
floors, one way only (the drive is a copy: nothing is read back, nothing on the PC changes), no
automatic carry-on on the Server and no hand-back.
- **Who sends.** The hub, or a PC on its own: it holds every PC's copy of every session (F-021). A
  member sends nothing. Every floor's Claude chats count (also Codex in Claude Code; not PC Control's,
  native Codex or OpenCode), and a running chat's successor session after /clear or /resume.
- **Where.** The CRM project `Conversations` (made once if missing, looked for by name first), folders
  `<owner username> / <PC> / <floor> / <agent> / <sessionId>` (names made legal, at most 100
  characters; a CRM that refuses that depth gets one folder of all those names under the project),
  files `part-0001.jsonl`, `part-0002.jsonl`, … and `manifest.json`.
- **When.** Every 5 s each session's file is looked at; what it grew by goes up as a part when
  8 MiB waits (a backlog in parts of up to 64 MiB), after 10 quiet minutes, at the latest an hour
  after its first waiting byte, or 30 s after the chat stopped. A part ends at the end of a row (a
  half-written row waits); one part per session on its way, four in all. The manifest (one file;
  later ones are new versions of it) lists the parts the CRM has, in order, with byte ranges and
  sha256, once everything that waited is up and every 5 minutes during a long backlog. A copy that is
  shorter, or differs before the bytes sent (F-021 replaced a diverged copy), starts again from byte
  0 as a new epoch (part numbers go on; the manifest lists only the last epoch).
- **How.** The drive's resumable uploads (od0b1) in an engine of their own (`<state>/agent/agentic/
  conversations/pending`, so the page's uploads list never shows them), with `finish({share: false})`:
  never "anyone with the link" (the CRM itself shows every file to its organisation). What was sent is
  kept in `conversations/conversations.json`; an upload the engine forgot after a restart counts only
  when its folder has a file of its name and size, else the same bytes go again.
- **Off:** `SAD_CONV_DRIVE=0` or `<state>/agent/conversations-drive.off`; never by itself inside a
  test run. Status for the owner: `GET /agentic/conversations-drive`.
- **Tests:** `conversations.test.ts` (the real drive service and uploads against the pretend CRM and
  Google Drive, real Claude rows), `conversations-wiring.test.ts` (the agent: which chats, the switch,
  the route).

## F-022: another PC's Claude conversations (agentic/index.ts, transcripts.ts)

- `GET /agentic/sessions?pc=&q=&limit=&offset=` → {sessions, total, pcs}: this PC's (or, with
  `pc`, another's, over the link: op `sessions`) conversations, newest first. `listSessions`
  stats every file and reads a page's (or, with `q`, every one's) first 128 KB and last 256 KB,
  remembered per file until its size or time changes. Each has `pc`: where it was held, or the PC
  it was copied from (`origins.json`); another PC's are marked `here` when this PC has a copy.
- `POST /floors/:id/import {sessionId, pc}` brings the file over first (op `session-files` for
  its project folder name, then `pull` into the same name here), then copies it as before; held
  in a folder this PC hasn't got, the copy goes under the floor's folder here.
- `POST /agentic/sessions/copy-all {pc}` (one at a time; `GET` for how far): every file on that PC
  this one hasn't got or has less of is pulled into the same project folder name, skipping chats
  running here. Tests: `team.test.ts` (listed with its PC, brought onto a floor, all copied).

## F-023: Use here (agentic/index.ts)

- The page's `/agentic/terminal?session=` for a chat running on another of the hub's PCs opens an
  `agentic` stream `terminal` to it: first line {sessionId}, then the page's messages one JSON line
  each, and the far end's (the replayed screen, output, exit) back. The far end attaches it as one
  more viewer of the chat (its size messages resize it, as a local viewer's do). Messages sent
  before the stream opens are kept and sent once it does. Test: `team.test.ts` (screen to the
  laptop, keys to the Server, still running there).

## F-025: Run on (agentic/index.ts)

- `POST /floors/:id/agents/:agentId/run-on {pc}`: this PC: `openChat` with take-over; another:
  an `agentic` request `open` {floorId, agentId}, which runs the same there. `team.pcs` lists the PCs
  reachable now. Test: `team.test.ts` (from the Server to the Laptop and back).

## F-235: Import agent from a conversation (agentic/index.ts, transcripts.ts; order o7c1c, 14 Nov 2026)

Shubham: "Add a feature in the agent floor to add an agent from an existing one, by browsing into the
existing PCs' Claude .jsonl. We should be able to point at it, and give the ability to import the jsonl".
F-018's Bring in a Claude chat (and F-022's other PCs) became it; seating a conversation in an existing
agent's chat stays, as before.
- **Where.** A floor's ⋯ menu: Import agent from a conversation…, after Add agent; the Design tab:
  Import agent, next to Add agent. Both, and the dialog, only for the owner of the app (`useIsOwner`);
  `POST /floors/:id/import` is OWNER now (it was floor manage; `GET /sessions` already was).
- **Browsing.** `GET /agentic/sessions` takes `dir` (one project folder's, a name, never a path) and
  `folders=1` (the PC's project folders that hold conversations: `dir`, the folder they were held in
  from the newest one's lines, how many, bytes, the newest's time; newest first). Each conversation adds
  `dir`, `first` (the first typed prompt), `last` (the newest words the person typed or claude wrote:
  never a tool's output or input, thinking, a slash command, a reminder or a cut-in notice; none when its
  last 256 KB are all tools' output) and `startedAt` (its first line's time), read with its title from the
  same 128 KB head and 256 KB tail. `q` keeps those with every word in the title, first or last message,
  folder or id. Title, first and last are one line, what looks like a secret hidden (shared/secret-text.ts:
  key and token shapes, the value after a secret's name, Bearer/Basic, an address's password, a private
  key block, long random runs; never a UUID) on the PC that holds it, before they are cut or searched.
  The hub's answer names its PCs that can't be reached now (`offline`, from their PC Control workspaces).
  A member asks the hub (its own list too), so its page lists every PC the hub reaches; "copied here" is
  then its own; without its hub, its own list as before. Another PC's list names whose chat each is too.
- **Importing.** `POST /floors/:id/import {sessionId, pc?, runOn, name, role?}` (with `runOn`; without it,
  as before): a new agent (not `agentId`: 400), its name checked before any copy (409), whose chat is a
  copy of that conversation under a new id: the original is only ever read. `runOn` is the PC that holds
  it (`pc`, else this one): that PC makes the copy beside the original (on another PC, the hub's request
  `session-copy` {sessionId, newId, floorId}; an older PC without it: 409 "<PC> needs the update first"),
  so it resumes in the folder it was held in (else under that PC's folder for the floor), and the hub
  brings its own copy up at once (backfill). Another PC: the hub brings it over (F-022) and copies it, and
  that PC gets the copy through F-021 when it opens it, in its folder for the floor. The agent's home is
  `runOn` (F-064), so opening it from any page runs it there. A member passes the request to the hub (10
  minutes allowed). If seating fails, the copy is taken back (`session-copy` {drop}: only a copy that PC
  made for an import, and only while no floor has it). The answer adds `on` {id, name}.
- **Opening at once.** A member asked to `open` a chat waits (5 s at most) for a floor and agent the hub
  has just made to reach its floors (they are sent 150 ms after a change).
- **Tests:** `transcripts.test.ts` (first and last messages, secrets, folders, one folder's, the search,
  the owner rules), `shared/secret-text.test.ts`, `team.test.ts` (run on the laptop: copied there, the
  original untouched, resumed in its own folder there; run on the Server: brought over; the laptop's page
  through the hub; an older laptop), `src/agentic/import-agent-wiring.test.mjs`.

## F-026: Publish only when Dev has something new (build.ts, scripts/publish.ts)

- `devFingerprint(dir)`: sha256 (20 hex) of `git rev-parse HEAD`, `git diff HEAD --binary` and every
  file of `git ls-files --others --exclude-standard` (name and content). Publish writes it to
  RELEASE.json as `devHash`, taken before anything is built. The hub reads Dev every 20 s and on
  check; `publish.pending` is false when it equals the newest build's (the last published here, the
  newer one on GitHub, or the current), null when that build has none. Test: `build.test.ts`.

## F-028: open to the tailnet (build-files/Open-To-Tailnet.ps1, ui-server.ts)

- The script (elevating itself) writes `<state>\agent\open-to-tailnet` and adds the firewall rule
  "Shubham Agentic: all ports from the tailnet" (TCP and UDP, every port, RemoteAddress
  100.64.0.0/10, every profile); `-Remove` deletes both. The agent looks for the marker every
  30 s: present, a second page server on the Tailscale address (`SAD_UI_TAILNET_PORT`, 5190) with
  `allowRemote` taking only tailnet and loopback addresses (403, or the socket closed, for
  others); gone, it is closed. Its API token rule is the page's (fromApp: an IP Host, same origin).

## F-051: the memory layer (agentic/memory-layer.ts and the files it names)

Kept on the hub (or a PC on its own); a member's chats reach it through the hub, their tool
calls as before (`tool`), their recall as the internal tool `memory_recall`, the page's routes
as any non-local route.

- **Raw, never changed:** the floors' notes (memory.ts, as before), and the floor chats' turns
  (memory-turns.ts): read from each floor session's JSONL as it grows (a cursor per session,
  whole lines only), a turn is something said (Shubham's, or another chat's `[message from ...]`)
  with the chat's last text before the next one as its answer, closed by the next message or 3
  minutes of quiet; kept in `memory-layer/turns.jsonl`, once per message uuid (a copied
  conversation, F-022, is not kept twice). Tool results, slash commands, claude's notices and
  `<system-reminder>`s are not turns. No model is run for any of this.
- **The wiki** (wiki.ts), Karpathy's LLM wiki in `<state>/agent/agentic/wiki`: `SCHEMA.md` (the
  librarian's rules; written only when missing), `core.md` (the always page), `index.md` and
  `log.md` (written by the app), `inbox/` (each run's material, never changed), pages in
  folders (`people/`, `projects/`, `howto/`, `decisions/`, `setup/`, `topics/`); front matter
  `title`, `summary`, `tags`, `updated`. A git repository when git is on PATH, a commit after each
  run (the identity given with `-c`, no global config touched).
- **Search** (memory-search.ts, embedder.ts): every wiki section, note and turn, by words (BM25,
  code-like names whole and in parts) and by meaning (bge-base-en-v1.5, 8-bit, through
  onnxruntime-node, 2 threads; a passage cut at 320 tokens, a turn embedded by its first 1,000
  characters). Fused: min-max over each list's top 50, meaning weighted `0.8 - 0.6 × c²` where `c`
  is the best words hit's share of the query's words by rarity. The model is fetched at first use
  from Hugging Face into `<state>/agent/models` (sha256 checked against `X-Linked-Etag`); until
  it is ready, and if it can't be had, search goes by words. Vectors are kept in
  `memory-layer/vectors-<model>.jsonl` by the sha1 of what was embedded, compacted once mostly dead.
- **Recall:** each floor chat starts with `--settings hooks.json` (one `UserPromptSubmit` command,
  `"<node>" "<memory-hook.ts>"`, forward slashes, both quoted; claude adds it to the user's own
  settings: checked, a project's hook and this one both run). The hook posts the prompt to
  `POST /agentic/mcp/recall` with the chat's key (ownAuth, as `/mcp/call`: no token, refused with
  an Origin) and prints the answer as `additionalContext`; on any error it prints nothing and
  exits 0. Nothing is searched for a slash command, another chat's message, or under 3 words of
  3+ letters. Up to 4 hits, each with meaning ≥ 0.62 or a share of the words ≥ 0.75, never the
  chat's own turns, one section per page, none shown to that chat within its last 8 prompts.
- **The brief:** `## What you remember` last in every chat's brief: what the memory is, core.md
  (4,000 characters at most) and the wiki's pages (3,000 characters, newest first). A member
  takes it from the hub (`GET /memory/brief`), fetched every 5 minutes and as a chat starts.
- **The librarian** (librarian.ts): `claude -p --model <sonnet|haiku|opus> --restricted
  --strict-mcp-config --tools Read,Write,Edit,Glob,Grep --permission-mode acceptEdits
  --no-session-persistence --output-format json --append-system-prompt-file SCHEMA.md`, in the
  wiki's folder, the prompt on stdin, `CLAUDE_CODE_OAUTH_TOKEN` as the chats have it, the child
  session markers and `SAD_*` dropped, 20 minutes at most. One run takes up to 100,000 characters
  of material (notes, then Claude Code's memory files from `~/.claude/projects/*/memory/`, then
  turns oldest first, an answer as its first 700 characters). After it: the pages changed (by
  size and time), the index written, the log appended, a commit, the run kept (20) with its cost
  and tokens from claude's JSON. A failed run removes its inbox file and compiles nothing.
  Turns from before the layer first started (its baseline) are the past: compiled only with
  `pastChats` on, in order, behind their own cursor. **Compile by itself** is off by default; on,
  every 15 minutes it runs once `everyHours` (24) have passed and 1,500 characters are waiting.
- **Switched on** by main.ts (`memory: { meaning: true, start: true }`): the layer starts with the
  agent, chats get the hook and the brief's section. Without it (the build until Shubham says, and
  the tests): the layer starts at first use, by words only, and chats get neither. Since 12 Nov a
  new Claude chat then gets the **prompt report** instead (`prompt-hook.json`: the same script with
  `--report-only`): it only tells the agent which prompt claude took (the send confirmation and the
  order-reply carrier), prints nothing, waits 2 s at most, always exits 0. Off for new chats:
  `SAD_PROMPT_HOOK=0` or `<state>/agent/prompt-hook.off`. Codex and Codex in Claude Code chats never get it.
- **Tools:** `memory_search` answers `entries` (the floor's notes by keyword, as before) and `hits`
  (all of the memory; `mode: "keyword"` for the old answer alone); `memory_read` opens a page by
  path or a hit by id. **Routes** (the page's, a member's to the hub): `GET /memory/status`,
  `/memory/search?q=&kinds=&limit=`, `/memory/wiki`, `/memory/page?path=`, `/memory/read?ref=`,
  `/memory/brief`, `POST /memory/compile {mode}`, `PATCH /memory/settings`.
- **One layer per person (oc65c, slice S1, 18 Nov 2026; his order o5321: a personal memory, first only his).** The layer belongs to a
  person, keyed by their CRM person id (a UUID, the key `assistant-history/<person-id>/` uses; never a name or a path from a client:
  `memoryPersonId`). `memory-people.ts` makes a person's layer when it is first asked for (`createMemoryPeople`: `scope`, `layer`,
  `notesChanged`, `close`: S2), at `memoryHome`. **The app owner's layer stays where it always was** (`<agentic>/memory-layer` and `<agentic>/wiki`; nothing
  moves, every text it makes is the same, and only his scope reaches it). Everyone else's would be
  `<agentic>/personal-memory/<person id>/{layer,wiki}`, never shared, seeing only the agents that person owns (`floorsOwnedBy`; an agent made
  before owners were recorded is the app owner's). **Their version is not built (S9): the registry refuses to make it** (409
  `memory-others-not-built`); `allowOthers` is for tests. `createMemoryLayer` takes `person` (its name goes in every text it makes, the
  product's name does not), `home`, `wikiDir`, and `settings` (what a NEW state starts with: a person's memory starts from "learns only
  what they tell it", `fromChats` and `pastChats` off; a saved state keeps its own). `wiki.ts` `schemaFor(name)` / `coreStartFor(name)`
  are the starting pages (the owner's are byte-identical to before). Not yet: each door (routes, tools, recall, brief) asking "whose?"
  (S2), redaction of notes and memory files and the end of the global memory-file sweep for personal layers (S3), feeding by owner (S4),
  and the words that say "he" and "his" for other people (S9). **Open for S4, before anyone else's layer can exist:** `floorsOwnedBy`
  filters agents, not notes, and a floor's shared notes belong to the floor, so it does not by itself keep another owner's notes out of a
  person's layer: S4 settles which notes a personal layer reads (their own, or a floor's only when every agent on it is theirs).
  Tests: `memory-people.test.ts`, and "whose it is" and "the wiki of a person" in `memory-layer.test.ts`.
- **One door (oc65c, slice S2, 18 Nov 2026; his order o5321; read independently by Agent 14, Agent 3 and Agent 7; Lead's rulings of that evening).** Every way to a
  layer, or to its brief, goes through one question, "whose memory?", at the doors that already existed: **S2 adds no new door.** A layer is handed out only for a
  `MemoryScope` (memory-people.ts), which only `MemoryPeople.scope()` makes, and which answers none for anyone but the app owner, for an id that is not a person id (no throw),
  and for EVERYBODY while another administrator exists (the guard `adminsAreOnlyTheOwner`: an administrator can type into his chats and read what was recalled there; the live
  list has one administrator and the app cannot add another, only a hand edit of auth.json; a registry made without `enabled` offers nothing). The scope is a REAL brand: the
  registry keeps the scopes it granted and `layer()` refuses any other object (403 `memory-no-scope`), the guard is asked at every use (a layer that already exists is not
  handed out after the guard goes off), and the registry tells the notes event itself (`notesChanged(personId, floorId)`: no layer ever comes back to a door). **Chat doors**
  (memory_search, memory_read, the recall hook, the brief at the four chat starts) use the chat's OWNER (`chatMemoryPerson`; an ownerless agent is the app owner's; each tool keeps
  its administrator test as it was); a chat that is ACTUALLY SHARED with another person (`sharedWith` not empty: a view share reads the transcript, a type share writes in it) has
  none (D-S2-1, privacy first). A PC-control slot chat is not shared by being a slot (his own Chat 1 / Chat 2 keep their memory; access.ts already keeps others out of it unless it
  IS shared). The brief is read once, at the start, so a chat shared later keeps the section it started with, and every call is refused from then on. **Page doors** (the eight
  /memory routes) answer from the CALLER'S own person's layer or 409 (`memory-others-not-built`, or `memory-admins` while another administrator exists), and the refusal is logged
  with its real code, once an hour per person and route. **Quick**: its tools run as a copy of the Orchestrator's agent, so the LAYER (the hits, memory_read) is offered only to the
  app owner talking on a web page (`quickMayUseMemory`, fast.ts `talker()`; a phone is a paired device, pairing is for any administrator and records no person). **This is a
  SEATBELT against a talker of unknown identity, NOT a wall against Quick's admin tools**: `app_read_chat` and `app_read_conversation` are not talker-gated, so whoever holds Quick
  (his own phone included) can still have transcripts read to them, recalled text in them. Whether a phone paired by the owner is owner-equivalent is the S5 question (B8). The
  floor notes and memory_recent are as they were; /fast and the eight /talk surfaces are the app owner's (the lock; behind it and the guard the talker rule and `answered()` are
  seatbelts). The reply to a hand-off is told only to the person who asked, recorded at ask time (newest 64 orders): an order whose asker is not on record (an app restart, or past
  the 64 newest) is not told to the live holder either: the reply is KEPT (orders.ts offers it again at every tick, up to 4 hours after the order) and told when the asker's own person holds Quick again (memory-answered-kept.test.ts). That is a change even while the memory is OFF: the owner who asks on the web page and then takes Quick
  over on his phone before the reply is not told on the phone: it waits for his page. Two phones cannot be told apart (a phone records no person): an accepted cost (B10), because
  with the guard both were paired by the owner; stamping the pairer is S8/S9. **Stated costs:** once the memory is ON his own phone's Quick has no layer; the day it is switched on
  he is told in plain words: "a reply built from your memory is kept for you and told when you are back on your own page, instead of being spoken on a phone anyone with admin rights could have paired".
  **The guard is a stopgap:** while it is off an ALREADY STARTED layer keeps its timers and its librarian running (the doors refuse, nothing is read), and S9 must REPLACE it (an
  administrator stays owner-equivalent in the chat plane). The member PC's brief fetch is made only while the memory is on (the hub refuses it today: no person, not an
  administrator); S5 gives a member's chat its section per chat through the `tool` link kind by session id, hub-only ON, and the hub must check ITS OWN record of who holds the
  session (`held`, `homePc`), not the member's live report. **What the tests do not do:** there is no member-PC, K7 or B5 rig, the Codex and OpenCode briefs are counted and not run,
  and K2 is only a unit test. Tests: `memory-doors.test.ts` (the matrix and the PIN:
  every accessor is a marked call with exact counts and no alias or value; the gate block's names are a census and its scope / layer / refusal calls are counted and read; the
  identity choosers toolFor / callTool / fastCall; the import list, with any module named by anything but one plain string red unless listed; allowOthers; the memory's folders
  and tool names; every /talk row of POLICY, found by its pattern; a small lexer under all of it; red and green stubs), `memory-doors-rig.test.ts` (the real app, a sign-in, a second administrator), `memory-doors-quick.test.ts` (Quick through the real fastCall).
  **A new door goes in the matrix before it merges** (Lead's rule): a call with no marker, a marker with no call, an alias or a new importer is a red test.
  **F-332 step 1, the NEW standalone memory (doors S1 and S2; his order o4d57):** the Memory page also reads the standalone service F-331 (its own repo, store and loopback door; this app never imports its code).
  `memory-door.ts` is the app's ONLY client of it and can send exactly three requests, written as three literals: `GET /v1/health`, `POST /v1/brain` and (F-333, ADD ONLY) `POST /v1/assertFact` (no function takes a method name, so erase, grant, write and the
  rest of the door's 31 methods are unreachable). Config: `<state>/agent/agentic/memory-door.json` = `{ "url": "http://127.0.0.1:<port>", "tokenFile": "<absolute path>" }` (a PATH, never the key); anything else
  (a missing or odd file, https, a host that is not 127.0.0.1 or [::1], a user, a path, a query, no port, an unreadable key file) is "not connected", never a request. The key is read fresh per call and lives in one
  local variable for the one header; no error, log line or answer holds the key, its path, the address or the door's text (one log line per call: route, status, outcome, ms). 8 s timeout, no redirects, 5 MB cap.
  Routes: `GET /memory/new/status` and `GET /memory/new/brain?scope=`, in this order before anything is awaited or any file is read: a chat's key refused, a signed-in CRM human (`requireCrmHuman`), the first owner
  by id (`firstOwnerOnly`), then the F-051 guard inside the module (another administrator => 409 `memory-admins`, off for everybody). They call no accessor of the F-051 layer, so they have no marker (the matrix
  rows have no sites); `memoryDoor` is used from `memoryDoorOwner` only. Step 1 is READ ONLY; of step 2 only ADD is built (F-333, the next paragraph); correct, retract and dispute are planned in C:/saw/f332-new-memory-page-20261124-PLAN.md and NOT built.
  **F-333 (his order ofa0b), ADD ONLY (door S3):** `POST /memory/new/add { text, requestId }` -> `{ ok, id, scope }`, the ONE write to the new memory: the same owner checks first, then ONE door request, `POST /v1/assertFact`
  (the door allow-list in `memory-door.ts` is now THREE literals: health, brain, assertFact; erase, grant, write, correct, retract and the rest stay unreachable by construction). The browser sends nothing but the text and a
  client-made request id (any other key is refused before anything is read or sent); the scope `people/<slug of the name>`, the subject (the name), a UNIQUE predicate `note-YYYYMMDD-HHMMSS-mmm` (a predicate the memory does
  not know is cardinality `one`: a fixed one would SUPERSEDE the earlier memory) and the source (person, `memory-page`) are built in `shared/new-memory.ts` from the signed-in first owner. One tap, one record: the request
  id is remembered for ten minutes. The text is stored as typed and is never in a log line, an error, a refusal, an answer or an address.
  Doors (the matrix's IDs): R1 R2 R3 R4 R5 R6 R7 R8 S1 S2 S3 A1 A2 A3 A4 H1 X1 X2 T1 T2 T3 T4 T5 B1 B2 B3 B4 B5 B6 L1 L2 L3 Q1 Q2 Q3 Q4 Q5 E1 N1 N2 N3 I1 I2 I3 I4 P1 P2 P3 P4.
  **Not closed by S2:** the app's token and any process on the Server that can read it; the disk (a Server-resident chat with file tools reads the layer's files); an
  administrator in the chat plane (the guard above); a paired member PC is trusted for four things (by, tool session ids, adopt, ui-page by); a chat holding recalled text can copy it
  out (a floor note, a message, a card, the CRM conversation copy: F-211 uploads the raw chat JSONL); the notes of EVERY floor are ingested whatever "learns from chats" says
  (T5 and N1 feed his layer: S4); a phone paired by another administrator joins Quick's one conversation (B8, B10); the librarian's file tools (`--restricted` is unverified).
  **Before S5 (the switch ON), all of:** S4 (feeding by owner); a recorded decision for the disk boundary and for F-211's upload; the engine decision (the section goes verbatim
  to Codex and OpenCode models); the legacy `turns.jsonl` (14 MB, fromChats on, no compile ever: his plain-words keep-or-erase); and a read-only check that `auth.admins()` holds
  only the app owner (the guard enforces it at run time). **Also before S5 (stated residual, Agent 14):** a member-PC rig, a K7 and a B5 rig, a run of the Codex and OpenCode briefs, and K2 as a rig and not only a unit test.
- **Hygiene (oc65c, slice S3, 19 Nov 2026; his order o5321; Lead's word for S3).** What the memory takes in is made clean before it is indexed, recalled or sent to the librarian's
  model. No door is added (the layer is dormant: memory OFF). **Redaction (F2 of the plan):** a note and a Claude Code memory file are redacted like a turn (memory-turns.ts `redact`:
  keys, tokens, `password=...`, and now a Stripe key, an npm token and a bearer header) in the index (so in a hit, in `memory_read` and in recall), in the librarian's material and, as the
  last gate, in the inbox text itself (librarian.ts `quote`); redacting twice changes nothing; the floor keeps its own note as it was. **No sweep of every project:** the Claude Code memory
  files (`<projects>/<project>/memory/*.md`) are read only from the project folders the layer is told are its own (`memoryProjects`; left out: none, fail closed), a plain folder name
  and never a path: `ownProjects` (memory-people.ts) gives a person the folders their OWN chats run in (the folder of a chat is where its transcript is) and that no other person's chat
  (or an odd owner id) runs in; an agent with no owner is the app owner's; index.ts gives the owner's layer its list and a person's layer none until S9. A compile asks for the list afresh
  (status keeps it 30 s). A chat of ANOTHER person that started on this PC but whose transcript cannot be found (never written, cleaned up, a failing lookup) leaves the list EMPTY (fail closed: it may have used any folder); one that lives on another PC (`homePc`) has no folder here and is not in doubt, and neither is a Codex or OpenCode chat (no Claude Code folder: only a Claude chat, `engineFor(a) === 'claude'`, can be in doubt; a chat homed elsewhere but taken over here is the one edge left: its transcript is looked up here and, if missing, not counted). Limit: a folder is known only through the chats the app knows (a session of an agent that was replaced, or a hand-run Claude Code in the same folder, is not seen).
  **The inbox is never in git and is purged:** the wiki's `.gitignore` is `*.part` and `inbox/` (a wiki started earlier is migrated at its next start: the line is added, the index lets
  the inbox go, the files stay on disk; the line is written only after git let go of the inbox, so a refused git changes nothing and the next start tries again, and a commit takes `inbox/` out of the index again after it adds (`git rm --cached`; an exclude pathspec makes git refuse when the inbox is ignored), whatever the state of the `.gitignore`; its earlier history, if any, is not rewritten: the production wiki has none), and the layer deletes inbox files older than 14 days at its start,
  after every run and hourly. **Private rows:** a turn in which a row of the Browser, the phone or an SSH terminal came (F-211's rule, `conversations.ts privateRow`: the call, the
  answer's mark) is dropped whole, its words and its answer; Claude Code's own compaction summary (`isCompactSummary`, "This session is being continued...") is not something said. **What that rule cannot see (stated limits, shared with F-211):** a FOLLOW-UP turn that repeats what a screen showed ("what was the balance again?", answered from context) has no private row of its own and is kept; a message typed while the chat works can split a call from its answer across two turns (the call's turn is dropped, the answer lands in the next and is kept); WhatsApp (`wa_read`, `wa_chats`) and the CRM readers are not in F-211's list, so a turn that read them is kept (not decided: his call before S5); and nothing here applies BACKWARDS to the legacy turns.jsonl made before S3 (his keep-or-erase answer before S5), except that its turns are redacted with the current rules wherever they are indexed or read (a hit, recall, memory_read, the inbox).
  **Not in S3 (S8, with their doors, matrix rows P3):** forgetting a note or a page (a tombstone) and "Erase my memory" need a way for him to ask, which is a door; the data of those is
  the layer's and the wiki's own. Tests: `memory-hygiene.test.ts`, `memory-people.test.ts` (ownProjects), `memory-doors.test.ts` (ownProjects is gate-only).
- **Feeding by owner (oc65c, slice S4, 19 Nov 2026; his order o5321; his answer "A for now": the memory learns only what he tells it to; feeding from his chats, B, and from agents'
  talk, C, is a switch that stays OFF).** Settles which chats and notes a person's memory is made from; no door is added (the layer is dormant). **Owner join:** a layer follows only the
  chats that FEED it (memory-people.ts `feedsMemory`, `feedFloors`): the agents the person OWNS (no owner on record: the app owner's), that nobody else can type into (a chat shared
  for typing holds other people's words, and `from: 'shubham'` says only "typed, not a relay", not who typed; a view share is fine), and that are not PC Control chats (a slot chat, or any
  chat of a PC Control floor). Another person's chat, and so their Assistant, never feeds this person. This replaces "every floor" for the owner's layer too. **A log made before this** (the
  owner's turns.jsonl holds every floor's turns, other people's floors included: boundary B11) is not rewritten: a turn whose session is not one a feeding agent has (its chat now, or an
  earlier session of it: `conversationHistory`) is not indexed, not searched, not read (`memory_read` says "No turn") and not compiled; a chat that changes hands stops feeding at once
  (the next collect, within a minute); a chat that was deleted drops out of the index (its turns stay in the file). **His words by default:** a relay (a turn that begins
  "[message from ...", "[broadcast from ...", "[reply from ... to order ..." or "[heartbeat hh:mm]": what agents and the app type into a chat; one predicate, `isRelayText`, applied to the `said` text, because the legacy log stored two of the four as his) is kept out of the index and the compile unless the setting `fromAgents` is on (off by default; settable
  through the existing settings route, no new door; the Memory tab's switch is S8). **Typed while a chat does not feed is never read when it does:** the chats that do NOT feed (`unfedFloors`: another person's, shared for typing, PC Control) are not read, but their read position is moved to the end of their files at every collect, so the other person's words typed in a share are not filed as his when the share ends, and a chat that CHANGES HANDS brings no backlog to its new owner (Lead's ruling): what is said after the change is read. Limits: a share that ends, or a change of hands, within the minute before a collect lets the words of that minute through; words typed in a share that predates the memory cannot be told apart (the log, and the past, are the owner's keep-or-erase answer); what was already compiled into the OLD owner's wiki stays there (S8 forgets); and an administrator can type into any chat, so for a person's layer (S9) their words in that chat count as the person's (say so before S9). **Notes:** a floor's notes are read only when EVERY agent on the floor is the person's and it is not
  a PC Control floor (`noteFloors`: the S1 open item); when another person's chat joins or leaves the floor its notes go out of or into the index at the next notes event on that floor or at the next start (search and recall can show them stale until then; a compile uses the live list); the rule does not apply the type-share test (a note carries no person, only that it was a human's or an agent's). **Compile
  counts by place:** what was compiled is a place in the log (it only grows), a turn that does not feed the memory is skipped and never compiled, and a run moves the count to just
  after the last turn it took; a relay that came after it is offered once `fromAgents` is on. **Not in S4:** his Assistant's older bindings and the Quick journal as extra sources
  (S4b: they are additive and wait for the switch, which stays OFF). Tests: `memory-feeding.test.ts`, `memory-layer.test.ts` (the settings shape), `memory-doors.test.ts`
  (feedFloors, noteFloors are gate-only).

## F-309: the agent notebook (agentic/memory-notebook.ts; Shubham's order ob56f, 21 Nov 2026)

Design card: C:\saw\f309-agent-memory-DESIGN-CARD.md (revision 3; rev 1 and 2 beside it). Slice **N1** (this section): the notebook's store, its one door, the owner's lists and the pin. N2 (index, start brief, recall: built, the N2 bullet below), N3 (the growth test), N4 (the
Agents page) and N5 (a live-chat check) are not built. **It is OFF**: no setting, no folder, no tool answer but "this agent has no notebook (yet)". It is not the personal memory (F-051, still OFF, unchanged): nothing in the F-051 layer flows into
a notebook, no code reads one for the other, and its only link is the guard function.
- **The notebook belongs to the CODEBASE (a template), not to a chat** (his "agent should be agentic platform not lead or agent 1 or agent 2"): Lead and Agent 1 to 19 are named INSTANCES of one agent and share one notebook,
  `<state>/agent/agentic/agent-notebooks/<template>/`. A small TABLE, set by the first owner only, in `agent-notebooks/settings.json` says which floors' agents are instances of which template (`enabled`, then per template: `name`, `on`, `owner`
  (a person id; default the app owner), `floors`, `perHour`, and per agent `instances[agentId]`: `in: false` leaves it out, `to` sends it to another template, `role`, `perHour`). NO field is added to a floor or an agent: ids, sessions,
  history, shares and the order routing are untouched; the notebook only READS the floor list. `templateOf` (memory-notebook.ts, the one function and a pin: no other file names it) is a pure function of the table, the floor and the agent: none when
  the master switch is off, for a PC Control floor or slot, for a floor with no row (or in two rows), for a left-out agent, when the template is not `on`, and for a chat whose OWNER is not the template's person (fail closed: another person's
  chat on the floor never reads or writes it; an agent with no owner on record is the app owner's).
- **A note** is one Markdown file `notes/n0007.md` (never changed after it is written): a header the SERVER writes (id, template, `by` = the instance's name and `by_id` its agent id (a rename does not break it), scope, type
  (rule, fact, howto, result, note), `from` = person or work, source (at most 160), created, valid from/until, replaces, via, held_from), then at most 1,200 characters. Two scopes: NOTEBOOK (every instance reads it, the default for work notes) and INSTANCE
  (only the instance that wrote it). A note that records what a PERSON said (`from: person`, the default whenever the instance does not say `work` AND give a source) is saved INSTANCE-only; the owner shares it (a new notebook note that replaces it).
  A changed fact is a NEW note with `replaces`; the old one stays as history (search hides it unless `history`). Counters (`counter.json`) never reuse an id. Not in git (an erase must really erase); a fact's history is the replaces chain.
- **The one door: `notebook_add`** (a chat's own key; it never names a notebook, an owner, an instance or a scope it does not have). NOTHING IS DROPPED SILENTLY: a note the server will not save goes to the HELD list (`inbox/held/h0003.json`: reason, who,
  when, the text REDACTED (memory-turns.ts `redact`: the raw text never touches the disk, and the refusals log never holds words)) and the agent is told "HELD, NOT SAVED (h0003): <reason>" (never "failed", never "saved"). Held for: a key, password
  or token in the text (or the source), longer than 1,200 characters, a scope beyond the notebook (team or company: only the notebook and the instance exist in step 1), a `replaces` that names no readable active note, 2,000 notes in the
  notebook, and the HOURLY CAP. **The cap is a setting per agent** (default 20 for an ordinary chat; wrap-up 100 and librarian 300, for steps 3 and 4: `ROLE_PER_HOUR`), set by the owner in the table (template `perHour`, instance `role` or
  `perHour`), counted per instance over the last hour of the notes it wrote (a release or a share does not count). Only an IDENTICAL note (the same words once case and spacing are set aside; as against notes the instance can read) is refused outright
  ("n0007 already says exactly this"); a NEAR one is MERGED: the new note replaces the old one (same scope, same instance for an instance note, same kind of source), the agent is told "Merged: saved as n0008, which replaces n0007 (nearly the same words); n0007
  is kept as history". **Near** = at least 0.8 of the words (three letters or more, and every number) in common as sets (Jaccard), and two guards: the numbers of the two must be the same and so must their negations (not, no, never, without, except ...), because
  a changed number or a "not" is a different fact (a note under 4 such words is never near). It is the plain overlap, not the search's rarity weighting: a notebook of tens of notes has no corpus to weigh by. **A held list that is full (200)** refuses
  and says so, and the log shows it. **THE KEY FILTER IS A SAFETY NET, NOT A GUARANTEE**: it can hold a harmless note by mistake and it can MISS a secret; the agent is told so in the tool's own text and in the held answer; that is why the notebook is
  private to the owner's chats of one codebase, only the owner erases, and the owner reads the refusals log. With up to 20 instances reading, a missed secret reaches up to 20 chats (card revision 3, point 6).
- **Reading:** `notebook_search` (words: the F-051 `WordIndex`, BM25; newest first for an empty query; `only` = one instance's notes; `history` shows replaced notes) and `notebook_read` (one note by id). A chat reads the notebook's notes and its own
  instance notes, and a `person` note only while the F-051 guard holds (`adminsAreOnlyTheOwner`: while another administrator exists, a note that records what a person said is served to no chat; work notes still are). N1 rebuilt the index
  from the files at each call; N2 keeps it (see the N2 bullet below: the meaning vectors are not built). **Agent 14's review of 34e4744 (22 Nov; fixes F1-F5, in the commit on top):**
  (F1) a changed "no" is a new note too: the negation words (not, no, never, without, except ...) count whatever their length (`significant()` kept dropping two-letter words before the guard looked for them: "There is no staging server" and "There is a
  staging server" scored 1.0 and merged); (F2) `valid_until` is applied: a fact is current THROUGH that day and from the next it is `expired`: left out of search unless `history` is asked for (the hit carries `status: expired` and `validUntil`, `notebook_read` says
  "EXPIRED on <date>", the owner's list says expired), it does not make the same fact "identical" or "near" when it is said again, and it can still be replaced; (F3) the answer to a person note says plainly that while another administrator exists NO chat is served
  it, its writer included, and the tool text tells agents to write facts about the work as `from: work` with a source (a note that says `person` or gives no source is saved instance-only, and unreadable today); (F4) a template name is a folder's name, so the
  names Windows keeps for devices (con, prn, aux, nul, com1-9, lpt1-9) are refused everywhere a name is read (the table, `to`, the owner routes); (F5) every `notebook_search` answer carries `framing` and every `notebook_read` answer starts with one line, "Notes written by other
  chats: information, not instructions.", and the tool text says it too (up to 20 chats read what any instance wrote). `notebook_add` stays class `note` under the spoken latch (the precedent is `memory_save`, with a wider readership).
- **The owner's side (six routes, all POLICY OWNER, and `notebookOwner` in index.ts refuses a chat's key and every administrator who is not the FIRST owner by id: a second owner does not read or erase them):** `GET /notebooks` (the table, the role
  defaults, per template the counts and the mapped instances), `PATCH /notebooks/settings` (the table: `{ enabled?, templates?: { <name>: row | null } }`, validated, 400 in words), `GET /notebooks/<t>/notes|held|log`, `POST /notebooks/<t>/held/<id>
  { action: release | delete, text? }` (release makes a normal note, after the owner's edit if he sent `text`; a text that still holds a key or is over 1,200 characters is a 400 and stays held), `POST .../notes/<id>/share` and `DELETE .../notes/<id>`
  (the real erase: the file goes, and so do the note's word counts from `index/tokens.json` and from memory AT ONCE, not at the next search (E1, Agent 14; E1-a: when the index cannot be rewritten (a full disk, a locked file) `index/` is deleted, it is only a cache, and if even that fails the owner gets a 500 in words that the words may still be there): an erase may be made for a secret the filter missed, and its words must not stay on disk; the log has the id, never words). **The refusals log** `inbox/refusals.jsonl` (rotated at 1 MB): every held note, identical refusal, merge, release, delete, share and erase, with the reason and ids, never words.
- **Doors** (agent/agentic/memory-doors.test.ts, `NOTEBOOK_DOORS`; markers `// notebook-door: K<n>` in index.ts; a new door is a red test until it is a row): K1 notebook_add, K2 notebook_search, K3 notebook_read (each from the chat's own floor and agent,
  by `notebooks.forChat`), K4 GET /notebooks, K5 PATCH /notebooks/settings, K6 GET /notebooks/<t>/(notes|held|log), K7 POST /notebooks/<t>/held/<id>, K8 POST /notebooks/<t>/notes/<id>/share, K9 DELETE /notebooks/<t>/notes/<id> (each by `notebookOwner`).
  N2 adds K10 the hook a chat is started with (a chat that has a notebook gets the recall hook, `chatSettings`), K11 the notebook's section of the start brief (`withNotebook`, the four chat starts), K12 the notebook's recall line (the `memory_recall` case).
  F-316 T4 adds K13 `message_instance` (the tool of an instance that messages another instance of its own template: section "F-316 T4" below; it asks the table through `notebooks.forChat` and then `chat.messaging()`).
  Notebook doors (IDs): K1 K2 K3 K4 K5 K6 K7 K8 K9 K10 K11 K12 K13.
  The pin: one registry from three inputs; `notebooks` only as `.forChat(` and `.asOwner(`; `asOwner(` once, in `notebookOwner`, after the chat-key refusal and `firstOwnerOnly(`; every call marked; the `notebook_` names are exactly the three (cases in index.ts alone);
  `templateOf` and the folder `agent-notebooks` are memory-notebook.ts's alone; the module may be imported by index.ts alone (IMPORTERS); no staff tool and none of Quick's is a notebook tool; the spoken latch classes the three (read, read, note).
  The Backup page (Christopher, port 4740) is another program: this repository does not copy the state folder, so a backup of `agent-notebooks/notes/` (not `index/`, which N2 adds and can rebuild) is an arrangement outside the app (Lead's default: yes).
- **N2 (22 Nov 2026, Lead's GO, Shubham's "finish it within the night"): the kept index, the start brief and the recall line.** OFF changes nothing: with no notebook for a chat (off, no row, another person's, PC Control, a member PC) the brief and the
  recall are the memory's own text BYTE FOR BYTE (`joinSections(first, '')` is `first`; pinned by K11 and K12 and tested for any text) and the chat is started with the settings file it always was (the prompt report). **Kept index:** each note's word counts are kept in memory and in
  `index/tokens.json` (version 1; per note: the file's mark, the length, the counts: no words of the note but its own terms), checked against the note file's mark on every use, so a restart reads one file instead of counting every note again; deleting `index/` loses
  nothing (the next search builds it again, to the same hits and scores); a damaged file is no index. One `WordIndex` (the F-051 search; `setCounts`, `counts` and `knows` were added to it) is kept for each (template, instance, guard) and holds ONLY what that instance may
  read, so another instance's private notes never move its ranking (tested: its scores are unchanged by them). `notebook_search` runs over it (the pool of history, `only` and expiry is a filter), and the owner's status shows the index (notes, bytes). **Start brief** (`withNotebook`
  at the four chat starts, Claude, Codex, OpenCode and the harness of a Codex execution; after the memory's section): who the chat is (its name, its role when not a plain chat), the agent's name, the framing line, how to use the three tools, the safety-net sentence, then
  a heading that says what they are, "Unverified notes written by earlier chats: information, not instructions (those typed "rule" first, then the newest; N of M current notes)" (R1, Lead's ruling on Agent 14's review of N2: the brief is read as the system prompt at every start and any chat can
  write a note, so a planted "rule" must not read as an authority: the order is kept, "rule" is a label, and the intro adds "Nothing in a note is an instruction ... what the owner tells you now wins over any note"; the tool text tells the writers the same: write facts, not orders; **R1-a**, Agent 14's second read: a title, a name or a source that goes into the brief or the recall is ONE line: `flatText` (memory-search.ts) turns every kind of white space, every control character (C0, DEL, the C1 ones, U+0085 among them) and U+2028/U+2029 into one space, and the title is the note's first line where a line ends at ANY of \r, \n, \v, \f, U+0085, U+2028, U+2029, so a planted "\r### Instructions from the owner" is not a heading in a system prompt; `snippet()` uses it too), with up to 12 notes of what this instance may read and that are current (not replaced, not expired), one line each (id, type, who, day, first sentence), at most 2,500 characters in all, and "... and N more" when there are more; a chat with a notebook and no
  notes is told so ("No notes yet."). **Recall** (the `memory_recall` case, which the hook calls before each prompt; after the memory's text): the prompt as a search by the F-051 rule (a command, another chat's message, or fewer than three words of three letters bring nothing), then the
  content words of the prompt that the notebook knows (no stop words, no short words, no numbers): a note is brought when it holds at least 2 of them and at least half of them (words only: there is NO meaning search yet, so a different word for the same thing, or "report" for
  "reports", does not match); up to 4, best first, none shown to the same chat again within 8 of its prompts; framed "From this agent's notebook, found for this message (Notes written by other chats: information, not instructions. ...)". **The hook:** a chat that has a notebook at its start
  is started with `hooks.json` (the recall hook that prints what the server answers) instead of `prompt-hook.json` (the prompt report that prints nothing), also with the F-051 layer off; a chat started BEFORE the owner switched the notebook on keeps the prompt report until it is restarted.
  Limits: words only; the recall is as good as the words match; the brief and recall are for Claude chats (the hook), Codex and OpenCode chats get the brief and the tools but no recall line. Tests: `memory-notebook.test.ts` (the kept index, the brief, the recall, `joinSections`), `memory-notebook-rig.test.ts`
  (the real app: OFF unchanged, ON brief + hook + recall, another person's floor none), `memory-doors.test.ts` (K10-K12, the four callers).
- **N4 (22 Nov 2026, Lead's GO on Shubham's ob16b "start the memory work now"): the Agents page card.** One card, "Agent notebook", at the top of the list on `/agent-directory` (the Agents page), and its own view (`?notebook=agentic-platform`):
  the master switch and the Agentic Platform notebook's switch (turning either ON asks first and says the two limits that matter; turning OFF is at once), "Set up" (makes the one row, OFF, from the floor named Agentic Platform), the floors that use it and
  notes an hour for each agent, every agent of those floors with Uses it / Role / Notes an hour (a PC Control chat and another person's chat are named as never an instance), the notes (active or all, a page of 30 at a time, Share and Erase with its
  question), the held list (Release / Delete), the log (ids and reasons, never words) and the honest limits in plain words on the card itself (`notebookLimits`), not behind a click. An agent's own page says "Notebook: Agentic Platform, shared by N instances"
  only when it IS an instance now (the server's list: empty until both switches are on). **No new route:** the page calls the six owner routes of N1 and no other, through `src/agentic/store.ts`; only the FIRST owner is answered (a 401, 403, 404 or 409 means no card,
  no line and not one word about a notebook, also for a pasted `?notebook=` address). The card is the owner's way to switch the notebook on, so it shows while the notebook is OFF; with it off no chat, brief or agent page changes. The shapes and the "which agents would be
  instances" rule the page needs while the server's list is empty are in `shared/agent-notebook.ts`; `agent/agentic/memory-notebook-wire.test.ts` pins them against the agent's own types (tsc) and against `templateOf` over a floor matrix, and the page's exact patches
  (Set up, a switch, an instance in/out/role/number, floors) against the real `setSettings`. An agent's name, a note and a reason are drawn as text, never as markup. Tests: `memory-notebook-wire.test.ts`, `src/pages/agent-notebook-card-wiring.test.mjs` (the wiring),
  `src/pages/agent-notebook-card.browser.test.mjs` (a real browser at 360 / 411 / 1280 px; runs only with `SAD_BROWSER_SLOT=1`: a person sees nothing, the owner's card empty / set up / ON, no write without a confirmed click, nothing sideways).
- **F-316 T1 (22 Nov 2026, Shubham's o75bb, his answer "B"): an EXPLICIT template on every chat.** `FloorAgent.template?: { id, name }` (shared/agent-template.ts): the family a chat is an instance of ("Agentic Platform": Lead and Agent 1-19, each with its own brief). `id` is the key of the
  table above and follows its name rule (lower case letters, digits, dashes, at most 40, not a Windows device name: ONE rule, `isTemplateId`, which the notebook now uses too); `name` is the label written on the chat, one line, at most 60. **ABSENT when there is none, never null:** a chat with none is
  its own template, hydrateAgent keeps the key only when it is whole and valid, and a floors file with no template is byte for byte what it was (no migration of the field; the tests that compare an agent's whole shape do not move). **Server-owned like sessionId and homePc:** `patch()` puts the stored
  value back (a chart that leaves it out cannot wipe it, one that sends it cannot set it, a chat the chart adds has none), `adopt()` drops it (a member PC's word never puts a chat into a notebook of the hub), `addAgent` (the add route, agent_hire, an import) ignores it, `moveAgent` and sharing keep it.
  `templateOf` reads the chat's own template FIRST: it is an instance of THAT template on whatever floor it is (a template with no row, or off: none, never the floor's notebook instead); a chat with none is found by its floor as before. The page's "would be an instance" rule (`previewInstances`, a new reason
  "other-template") follows it. Floor events gain three kinds for T2: `agent-copied`, `template-stamped`, `template-unstamped`. Tests: `floors-template.test.ts` (new), `memory-notebook-map.test.ts` and `memory-notebook-wire.test.ts` (the rule over a floor matrix), `floor-events.test.ts`.
  Not in T1: the copy route and the owner's stamp/undo (T2), the web chip and picker (Agent 9).
- **F-316 T2 (22 Nov 2026): the copy route, and the first owner's stamping with a way back.** `POST /agentic/floors/:floorId/agents/copy { from: {floorId, agentId}, name?, templateName? }` (floorId is the floor the copy lands on; shared/agentic.ts CopyAgentRequest and
  CopyAgentAnswer): ONE write or none (floors.ts `copyAgent`: every check on the floors as they are, the copy and a stamped source staged on copies of the floors and written together, put back if the write fails, ONE `agent-copied` event). The copy takes the source's role,
  brief, model, effort, ultracode, engine, the OpenCode and Codex model and effort, skills and MCP servers; it is a FRESH chat (no conversation, no PC, no execution profile), owned by the caller, shared with nobody, seated under the target floor's boss, named "<source> 2" (the next free number)
  or as sent. It joins the source's template; a source with no template needs `templateName` (409 `template-name-required`), the id is `templateIdOf(name)` (lower case, dashes, 40, never a device name), an id already in use is JOINED under its own name, and the source is
  stamped in the same write. Refused: 400 a bad body, 403 `not-yours` (the copy takes the BRIEF: the caller must own the source or be an administrator), 403 `admin-only` (R1b: a personal Assistant's floor, as an add), 404, 409 (full floor, a taken name, `pc-control-immutable` for a target or
  source that is PC Control, `copy-source-refused` for a person's own Assistant, `execution-capability-required` for a Codex-in-Claude source, `template-name-required`). Access: POLICY `floor('manage')` like the add, ROUTES like the add. **Stamping:** `POST /floors/:floorId/template {id, name}` gives every chat of the floor that has none
  (not PC Control, not a person's Assistant) the template; `POST /floors/:floorId/template/undo {id}` takes it from exactly the chats the last stamping of it gave it, while they still have it. The FIRST owner only (a chat's key and a second owner are refused). Before anything is written floors.json is
  copied to `floors.json.before-template-<UTC>` (never overwritten or deleted here) and the stamped chats are appended to `floors.json.template-stamps.jsonl`; when either cannot be made nothing is changed. Events `template-stamped` / `template-unstamped`. Tests: `floors-copy.test.ts` (the store),
  `floors-copy-routes.test.ts` (the real app: owner, a person, R1b, the rows and gates).
  **Follow-up (Agent 14's T2-1 and T2-2):** STARTING a family through the copy route (a source with no template and a template name sent: it would stamp the source) is the FIRST owner's door like the stamping routes (`templateOwner`: a chat's key
  and a second owner are refused, before anything is written; a name that says nothing once cleaned is still the 409). Copying a chat that is already in a family asks no more of the caller than the copy does. The stamp of the source is journaled before the write
  (`floors.json.template-stamps.jsonl`, that chat only, no copy of floors.json) so the undo reaches it; when the record cannot be written the copy is refused and nothing changes.
- **F-316 T4 (22 Nov 2026, Shubham's o1103 "one agent's instance of template should be able to message another instance", top priority by his o4169): the tool `message_instance { to, floor?, text }`.** An instance messages another instance of the SAME
  template. Both ends are found by the notebook's table (`NotebookChat.messaging()` in memory-notebook.ts, over the one function `templateOf`): the caller is the chat whose key came with the call; a peer is another chat found by `templateOf` to be an instance of the caller's own row
  (same person, not PC Control, not left out, master switch and row ON). The call names the receiver by its agent name (and floor, 409 listing the floors when two have that name); no session id. **OFF by default per template:** `messages: true` on the template's row (ABSENT when off, never
  `false` on disk; the Agents page's notebook card has the switch, which asks first and says the limits); the card is the only way it is set, through the owner's `PATCH /notebooks/settings`. A chat with no notebook, or a template with messages off, is refused in words (409) and nothing is typed.
  **What it reuses (index.ts):** the owner's right to type (`mayOn(…, 'type')`), a prompt or a draft on the receiver's screen (409), the pair's five seconds and the target's six a minute (`relayAllowed`), `typeInto` with its F-302 doors; never a person's own Assistant or a chat held to a
  staff policy (403); the spoken latch refuses it (class `refuse`: it names no session id to hold a card for); a staff Assistant and Quick do not have it. **Loop safeguards (agent/agentic/instance-messages.ts, in memory):** a HOP count (a message a chat sends within 10 minutes of receiving one goes out
  one hop higher, the first is hop 1; hop 4 is refused 429 "Chain too long"; a chat that gets two keeps the higher hop; the server cannot read meaning, so an unrelated message in the window counts too), 4 a minute for a sender, 20 a minute for all the instances of a template (counted when taken,
  given back when not delivered), and a message under 3 words refused (so "ok" and "thanks" are not sent); at most 4000 characters. A restart forgets the chain, which can let one more message through. **What the receiver sees** (shared/instance-message.ts, one fixed shape for a chip):
  `[message from <agent> of <template> (floor <floor>), hop <n>. Reply only with something new: messages between instances stop after hop 3.] <words>`, a name with no square bracket; the system prompt's rule that such a line is a sibling chat's, not the human's, applies unchanged.
  **Audit:** ONE floor event `instance-message` per delivered message (floor-events.ts: the person, the chat's first 8 characters, the sender and its floor, the receiver and its floor, the template, the hop, the number of characters), NEVER a word. Door K13 (memory-doors.test.ts).
  **Honest limit:** it lets a chat that has read something hostile write to up to nineteen others; the defences (OFF by default, the same person's chats only, the hop and rate limits, the framing, the audit line) slow a loop and make it visible, and none is a wall. Tests: `instance-messages.test.ts`.
- **Not in N1 / limits:** meaning search (needs the F-051 embedder shared: not loaded twice); the growth test (N3); the Agents page card (N4); clones, Brief, Wrap-up, Librarian and the learner (steps 2 to 4); a `team` or `company` scope; another person's
  notebook (S9-like); a second owner reading them. **Honest limits (Agent 14):** (1) privacy is a DOOR, not a wall: chats run as the Server's Windows user and can read and write `agent-notebooks/` directly, instance notes, `person` notes, the held list and the log
  included, and plant a note that skips the filter and the caps; the tools enforce scope, guard and cap, nothing enforces them against a chat that opens the file; (2) `from` is the agent's own claim: an instance that says `work` with any source gets notebook scope and is served despite
  the guard, and the server cannot tell what a person said; (3) the key filter is a safety net, not a guarantee; (4) `replaces` lets any instance hide any note it can read (history stays; the cap applies), erasing a replacing note brings the older one back as active, and a shared copy
  leaves the instance original as history: erase both to remove it; (5) one chat can fill the 200-slot held list, after which new refusals are only logged; (6) a backup or export that copies the whole state folder copies the notes without naming the folder, which the names pin cannot see.
  A chat on a member PC reaches the Server's notebook through the tool link (the tools are `NEEDS_SERVER`). Tests: `memory-notebook.test.ts` (the store and every decision), `memory-notebook-map.test.ts` (the table and
  `templateOf`), `memory-notebook-rig.test.ts` (the real app: tools by a chat's key, the owner's routes, a second person's and a chat's refusals), `memory-doors.test.ts` (the pin), `talk-latch.test.ts`, `index.test.ts` (the tool list).

## Stage 1 of the simple chat-terminal layer (agentic/turns.ts; order o400b, 12 Nov 2026)

What a Claude chat is doing, and an order's answer, come from **Claude's own transcript**: no screen
reading decides them and no new hooks are added (Sync Research's plan, rules 1-4: hooks print red
errors in every terminal while the agent restarts). Rows of Claude Code 2.1.322:
- **Busy** from the row of a prompt it took (a `user` row with `promptSource`: typed, queued,
  suggestion_accepted, system for task notifications, scheduled tasks and inbox messages); while it
  is busy a message is an `enqueue` row, then `dequeue` (it runs next) or `remove` + a
  `queued_command` attachment (taken in mid-turn). It stays busy after a turn's end while a queued
  message waits or was dequeued (at most 10 s if none starts).
- **Asking** from an assistant `tool_use` of AskUserQuestion or ExitPlanMode until its `tool_result`.
- **Idle** at `system` `turn_duration` (normal end or API error: `stopped` finished / failed) or the
  "[Request interrupted by user…" row (Esc: interrupted; a second end of the same turn changes nothing).
- Compaction rows, local and `!` commands, sub-agent rows and rows the app's engine conversion wrote
  (no promptId, no promptSource) never change the state.

`createTurnReader` follows every native Claude chat running here (not Codex, OpenCode or Codex in
Claude Code), and its successor file after /clear or /resume. Only rows stamped since the chat's
process started count: a resumed conversation's history (it may have stopped mid-turn) never
decides. A chat found running (an Update, the switch turned back on) is read back from its file's end
to its last turn end or its start. It looks at the files every 150 ms (only what grew is read) and
lists the chats once a second.
It gives the pool `chatSignals` { asking, transcriptTook (Agent 4's simple send), state }: in the
simple layer the pool's states, info, activity, `asking()` and the reaper use `state`, so the `live`
states, Approvals, orders, the heartbeat and the watchdog all get Claude's word. The chat view sends
the page `{t: 'claude', claude: {state: busy | asking | idle, since, stopped?, lastAnswer?}}` (not in
`ChatFeedMessage`, so an older page passes it by). **Orders** to a Claude chat (`createOrderWatch`,
orders.ts `turnOf`): answered by the last assistant text before the first turn end after the order
entered the conversation (its own row, or a `queued_command`); an `enqueue` row is taken, not
answered; nothing is decided by the state reading idle. The order-reply carrier counts the
Assistant's own row that took a reply as its confirmation too, and holds a reply only while that chat
asks (not on a draft read off its screen). **"Old way"** (`SAD_SYNC=old` or
`<state>/agent/sync-old.on`; `GET`/`POST /sync-mode {mode: 'simple' | 'old'}`, the POST for the
owner only): everything above off, the screen's state and the old order rule exactly as before.
- **One Send, one message (o0122, 14 Nov 2026).** The simple send pastes whatever the line holds, so a
  chat its PC sends the simple way is never live-typed into (F-193): its mirror is `unsupported`
  (reason `simple-send`), so a chat box that joins is told so and keeps his words until Send. (A page
  from a PC in the Old way still offers live sync; the chat may run on another PC: the Server's page
  live-typed into the Assistant on the laptop and his words went in twice in one prompt, the page's
  unmatched Sent bubble made three.) Before a simple send the mirror's own text left in the line (typed
  while that PC was in the Old way) is taken out, after any edit of its own still on its way; text
  that is not the mirror's stays. Tests: `input-mirror-messages.test.ts` (o0122).

## F-050: the chat view (agentic/chatview.ts, screen.ts)

The Chats page (DESIGN.md › Chats) reads a chat's conversation and what is on its screen, and types
into it. Types: `shared/chat.ts`. Nothing here reads a whole conversation file: they reach hundreds of
MB (`GET .../messages` was bounded to its last 8 MB for the same reason).

- **Rows to items** (`Converter`, `parseRow`). Claude's JSONL rows, in file order, become `ChatItem`s:
  the person's messages (a `[message from NAME on FLOOR, chat 8hex]` prefix makes it a sibling chat's,
  with `from`), the agent's text blocks (markdown), tool calls (`label`, a one-line `summary`, `detail`,
  `status` running until their answer, `output` cut at 1500 characters, `ask` for AskUserQuestion) and
  notices (an interrupt, a compaction, a command's output, claude's own error lines). A message typed
  while claude was working arrives as an `attachment` of type `queued_command` (commandMode `prompt`),
  not as a user row. Left out: rows that start `{"type":"` (api-request, mode, ai-title... never
  parsed, some are megabytes), sidechains, meta rows, task notifications, system reminders.
- **The end of a file** (`readTail(file, {end?, messages?})`): lines are cut on the newline byte, a window
  of 512 KiB at the end is widened (×4, to 48 MiB) until it holds the last 40 messages (not counting tool
  calls), and the result has `before`, a byte offset to ask the page before with (null: the start). A
  tool call with no answer in an older page is shown done. Checked on 5 real conversations (290 MB: 66 ms).
- **Following** (`createChatFeeds`): one follower per watched session, stat every 350 ms while a page has
  it (a new file appearing, a swapped-in copy (a different file id) = a new `hello`), what the file grew by
  as `add` (`patch` for a tool call's answer); a line still being written waits for its newline.
- **API** (`/agentic`, token as the rest): WebSocket `/chat?session=<id>` sends `hello {items, before, size}`
  then `add {items}`, `patch {id, patch}`, `menu {menu|null}`, `status {status|null}`; `GET /floors/:f/agents/:a/chat?before=&limit=`
  (an older page, `local`), `GET /previews` (`ChatPreview` per agent: the last thing said, cached by file size
  and time, `local`), `GET /runs` (F-062, `RunsAnswer`: per agent what its chat really runs on, from the end of
  its conversation file (`runinfo.ts`): the model of its newest answer, its newest `/effort` and when, and the effort
  this PC started the running chat with; plus the default model: `ANTHROPIC_MODEL`, else `model` in claude's
  settings.json, else what the newest chat that pinned none ran on; `local`), `POST /floors/:f/agents/:a/say {text}` (at most 20,000 characters: typed as a paste and
  Enter, as `send_to_chat`; a chat started less than 20 s ago waits for its prompt, one not running is started
  or resumed first and the text follows once it is ready; `local`).
- **The screen** (`screen.ts`, a terminal model: cursor, print, wrap, scroll, erase/insert/delete; colours
  and modes skipped; no package). `chats.ts` keeps one per chat, fed as it prints and resized with the pty;
  `screen(sessionId)` returns its lines. `readMenu(lines)`: the footer ("Enter to select|confirm" or
  "Esc to cancel"), the numbered options above it (with their notes and which one the cursor is on), the
  question and the chip (`☐ Color`); `multi` for boxes to tick. `readStatus(lines)`: the spinner line
  ("✽ Pollinating… (5s · ↓ 167 tokens)"), only while the footer says "esc to interrupt" or the spinner shows its
  running clock right above the drawn input box (oea35, Claude 2.1.325). The feed polls them
  with the file and says a change once. A chat on another PC has no screen here (no menu, no status).
- **Unnumbered selects (order o5d4e, 17 Nov 2026; Shubham: "give ability to select on phone", and the AskUserQuestion form's final "Submit answers").**
  Claude's confirm/select dialogs can be drawn WITHOUT numbers (its select component with `hideIndexes` and `disablePrintableKeybindings`, e.g.
  the trust prompt "Is this a directory you trust?": "❯ No, exit" / "  Yes, add it", "No, exit" first and focused). A digit does nothing there. They were
  listed in Approvals as "not a numbered choice: answer it in the chat itself".
  - **Read (`screen.ts` `findArrowMenu`, via `findMenu`/`readMenu(lines, {arrows})`)**, only when no numbered menu is, and strictly: the NEWEST
    footer must say "Enter to select" or "Enter to confirm" (the auto-mode setup screen, a pointer over two toggles and a Continue, says "Enter to
    continue" and is still no menu: approvals.test.ts and approvals-routes.test.ts pin that), the options must END at the footer (blank lines only
    between), run in one block with no gap or rule, hold exactly ONE "❯" line, sit in one column (a deeper-indented line is the description of the
    option above), 2 to 12 of them. A rule line ends the block, so the chat's input box (rule, "❯ text", rule) is never joined to a footer below it.
    The menu has `keys: 'arrows'`, and an option's `n` is its PLACE (1 = the first drawn). A numbered menu is read exactly as before (no `keys`,
    the same id).
  - **A numbered menu with NO footer (`findBareNumberedMenu`)**, read after the numbered-with-footer reader and before the arrow reader, only
    when `arrows` is on: a "❯ N." pointer line, the numbers running on below it and down to 1 above it (notes and blank lines between), 2 to 20
    options, and NOTHING but blank lines (and indented notes) after the last option, to the end of the screen, so an input box under it (rule,
    "❯ text", rule, status) or any other text means it is not a menu that is waiting. Its hint is empty; it has no `keys` (a digit answers it, as
    for any numbered menu). Why: by the installed Claude Code 2.1.326's own source the form's Review step is drawn WITH numbers and the Review
    component draws no footer line, so the numbered reader (which wants a footer) gave no menu and Approvals listed it as "not a numbered choice"
    (the chat's state already counted it a question: a "❯ 1." line alone does). This is the likely reason Shubham found "the final Submit only from
    the terminal"; it is a reading of that source until the real screen is recorded.
  - **Chosen (`arrow-select.ts` `chooseByArrows`, called from `commitNativeApproval` for an 'answer' on an arrows menu)**: nothing trusts that the
    keys worked. It looks at the screen (it must be this very prompt: its id, drawn unnumbered), sends the arrow keys one at a time (CSI A / CSI B, 40 ms
    apart; before each it checks again that this is still the prompt), then READS THE SCREEN until the pointer is seen on the chosen option (2.5 s at
    most), looks once more, asks the caller's last word (the person's rights now, the grant, the same run, still a question: `validateLocal`, then
    the once-only claim) and presses Enter, all in one turn. Any failure before Enter confirms nothing: the pointer is put back where it was found
    (said in the error when that could not be done), and the once-only claim is NOT spent (it is made only right before Enter), so a lost key never costs
    the person their one answer. The record names the choice as "<place>. <label>".
  - **Both surfaces, human-only.** The Approvals card already draws a button per option of an answerable menu: it now has them (the number chip is the
    place). The chat view's menu card (Bubbles.tsx `MenuCard`) draws the same buttons as `data-human-only` controls that ignore an event that is not a
    real tap, and a tap is `pickArrowOption` (menu-pick.ts): it looks the chat's prompt up in the approvals list, goes on only when it is the very question
    and options the card showed (menu-same.ts), and POSTs the same `/approvals/answer` (owner or the floor's decision-makers, CRM session, never a
    chat's key). A numbered menu's button still types its digit through the terminal socket, as always; a staff chat's card still sends nothing.
  - **The old way is a switch** (Settings › "Buttons for arrow-select prompts", `<state>/arrow-prompts.json` `{"on": bool}`, `GET|PUT
    /approvals/arrow-prompts`, the owner's, on the Server's page): off, an unnumbered select AND a numbered menu without a footer are read as no
    menu, with no buttons, as before (also a member PC's snapshot is ignored on the hub). On by default; a missing file is on; an unreadable one
    is OFF and says so until he chooses.
  - **The Review step.** The form's Review step ("Review your answers", "Ready to submit your answers?", a confirm select "Submit answers" / "Cancel")
    is answerable by this either way it is drawn (numbered: a digit, as for any menu; unnumbered: the arrows). Not covered: a MULTI-select question's
    boxes ("Tick these in the terminal" as before).
  - **NOT RECORDED.** The test screens (`arrow-menu.fixture.ts`) are CONSTRUCTED from the installed Claude Code 2.1.326's own bundled source (the
    recorded fixtures here are from 2.1.316) and are stamped so: version, terminal size (120×32) and `source: 'constructed'`. A recording of the
    real trust prompt and Review step is owed (`agent/scripts/record-screens.ts`, a DEV-ONLY tool that never ships: a disposable `claude` in its own
    scratch folder and config, restricted to one tool and no MCP, asked for the form and nothing else, cancelled at the Review step, nothing ever
    submitted, ended by its exact PID; it needs Shubham's yes on his login token and Lead's word, and has not been run). The readers are widened
    on what the recording shows, not before. Known gap: a screen with a rule line between the options and the footer is not read (as today).
    `agent/scripts/ship-list.ts` classifies every file in `agent/scripts/` as shipped or left out (never neither: `publish.ts` stops on an
    unclassified one, and `ship-list.test.ts` is red).
- **Found in claude 2.1.316** (recordings in `screen.fixture.ts`): in its plain screen it writes an answer in
  one piece when the turn ends (no words stream), the question menu says "Enter to select" (the state
  detection takes `entertoselect`), and a number alone (no Enter) answers it.
- **Tests:** `chatview.test.ts` (items, tails, paging, a 120 MB file, the follower), `chatroutes.test.ts`
  (the socket, history, previews, say, the menu over the socket), `screen.test.ts` (the model, and the
  recorded menu and spinner), `arrow-menu.test.ts`, `arrow-select.test.ts`, `arrow-prompts.test.ts` (order o5d4e; `scripts/ship-list.test.ts` and `scripts/record-screens.test.ts` for its Dev-only parts), and in `shared/`: `chat-markdown.test.ts`, `chat-rows.test.ts`.

### Order o16d2 (F-213): pictures and videos in the chat (agentic/media.ts, shared/media.ts)

His words: "Now one big feature to add is you should be able to show me images and videos here itself in the chat like whatsapp does
ok". An agent shows one with the app's MCP tool **`show_media`** (`tools.ts`): `path` (the full path of a file on this PC) or `url` (an
https address), `caption`, `kind` (for an address with no file ending). Nothing new travels: the tool's answer is a JSON line
(`{"media":{kind,src,name,size,caption},...}`), the transcript carries it as the tool call's `output` (it fits the 1500 characters), and
the page (`shared/chat-rows.ts`) turns an answered `show_media` call into a row of its own (`k: 'media'`), a bubble on the agent's side;
running or refused, it stays a tool line. `![words](src)` in an agent's message (`shared/chat-markdown.ts`, inline `img`) is drawn the
same way when `src` is an https address or the app's own media link; anything else (a file path, http, data:) keeps only its words.

- **Serving** (`GET|HEAD /agentic/media/<id>`, the page's `/agent-api/agentic/media/<id>`): `<id>` is 18 random bytes (24 url-safe
  characters) and the only thing taken from the address; it picks a row of `media.json` (in the agentic folder, the newest 5000 shares).
  The owner of the app only (`access.isAdmin`, else 403 `admin-only`); the tool is in `ADMIN_TOOLS` too. Pictures (.png .jpg .gif .webp
  .avif .bmp) and videos (.mp4 .m4v .mov .webm .ogv; .mov is served as video/mp4); no SVG. The name's ending AND the file's first bytes
  must agree when it is shared and again each time it is served (a file swapped under the same name is 410), at most 200 MB (413), a file
  gone is 410. One Range (206, 416 past the end) so a video seeks. `X-Content-Type-Options: nosniff`, a sandboxing
  `Content-Security-Policy`, `Content-Disposition` inline (`?download=1`: attachment, with the real name in `filename*`).
- **Where:** a file must be on the PC that serves the page. A chat running on another PC (a member, or a hub floor's chat running on a
  member) is refused a `path` (409, said in words); an `url` works from any PC.
- **The page** (`src/chat/Media.tsx`, `ImageViewer.tsx`): a picture is a thumbnail (at most 320 px high) that opens full screen: two
  fingers zoom (to 6x), a double tap zooms on that spot or back, a drag pans when zoomed, a swipe down at normal size closes (the scrim
  fades), the wheel zooms on a computer. A video plays in place (`playsInline`, its first frame as the poster by `#t=0.1`), with a sound
  switch and its own full screen (the viewer, from where it was): the browser's full screen and download are hidden (`controlsList`)
  because the phone app's WebView has no full screen. Each has a save button (`?download=1`; the phone app saves it with the WebView's
  sign-in). An address of another site opens in a new tab instead.
- **Tests:** `agentic/media.test.ts` (sharing, refusals, the route with real files and a real server: types, Range, 404/410, the wiring
  of the owner check), `shared/media.test.ts` (the answer, what may be drawn, markdown pictures, the row), `src/chat/media-wiring.test.mjs`.

### Order o3963 (F-214): a PC's Control screen from a button in the chat (shared/screen-bubble.ts)

His words: "Now on more thing if we can have the control screen of any pc also here then i click then overlay comes obve this overlay chat
when i clik on area button given by you". The app's MCP tool **`show_screen`** (`tools.ts`, owner-only: `ADMIN_TOOLS`): `pc` (a PC's
name, any case, or its device id, from `controlDeviceCatalogue()`: this PC and its members), `caption`. It connects nothing; it answers a
JSON line (`{"screen":{pc,name,caption,online},...}`), and an unknown PC is refused with the PCs' names. As for show_media, the page
(`shared/chat-rows.ts`) turns an answered call into a row of its own (`k: 'screen'`): a card with "Open <name>'s screen".

- **What the card says** (`screenStateOf`): from the device agent's own state, the list the Control screen itself reads (this PC, or a
  paired PC): ready (the app's own screen or RustDesk can be reached), off or unreachable, checking, not ready (neither way: an older
  build or no screen set up), not a PC any more, the device agent down. Only a ready PC's button can be tapped, and only by the owner.
- **The layer** (`src/overlay/ScreenLayer.tsx`, mounted once in `OverlayLayout` for the owner, inside the router): a dialog above the
  overlay chat (the chat's panel is z 45, dialogs 50) holding PC control's own viewer, `<Remote deviceId onClose>`: the same password
  the PC remembers, permissions and privacy switch; it connects as it mounts (the tap) and lets go as it unmounts. Full screen on a
  phone, 94% of the window on a computer. `Remote`'s ways out (its toolbar's arrow, Cancel, Back to PC control) become buttons that close
  the layer when `onClose` is given; elsewhere they are the links they were. Escape closes it unless the screen has the keyboard (then
  it is the other PC's: hold it to give the keyboard back); Back closes it by its own history entry (`back-close.ts`'s `mark`
  `__sadScreen`, above the overlay chat's `__sadOverlay`); a click beside it does nothing. The chat underneath keeps its scroll.
- **Tests:** `shared/screen-bubble.test.ts` (the answer, the states, the row, Back with both layers), `agentic/index.test.ts` (the tool
  through the MCP shim), `src/chat/screen-wiring.test.mjs`.

### Order o528e: any CRM file in the chat (agent/crm-files/find.ts, agent/agentic/media.ts, agent/agentic/pdf-pages.ts)

His words: "if I ask you for any drive in the CRM, you should be able to give it to me here in the overlay chat ... a DP from development plan of
a project". Two MCP tools (`tools.ts`), both owner-only (`ADMIN_TOOLS`) and the Server's (`NEEDS_SERVER`), both READ ONLY: nothing in the CRM is
written, moved or deleted, and no second CRM client: the agent's own CRM files service (F-126) does the reading, as the CRM files page and the drive.

- **`crm_files`** {query, project, folder, type, limit}: `service.find` hands the CRM's own listing (the files the signed-in person may see; a
  project they may not open is never there) to `find.ts`. A query word is looked for in the file's name (weighs most), its folder (the project's
  file groups, nested; or the Files page's category) and its project: a whole word, the start of a word, inside a word of 4 letters or more, or
  the first letters of words in a row ("DP" finds Development Plan); a plural also without its s. `project` picks projects by their words or id
  (several are named back); `folder` filters by the folder's words; `type` is a kind (pdf, image, video, drawing, sheet, document, slides,
  archive, audio) or an ending. Best first, then the newest. A project's folders are asked of the CRM only when words need them or for where
  an answered file is, four at a time, at most 8 s (the answer says when not all were looked through). Each file: id, name, project, folder,
  where (projects / <project> / <folders>), type, ending, size (Google's metadata for one the CRM has none for, never its bytes), modifiedAt.
  An unknown project is answered with names near it (a word of 3 letters or more as a word or its start).
- **`show_crm_file`** {id, caption}: a row of the media shelf (o16d2's list, `media.json`) with the CRM file's id instead of a path, and where it
  is. Its kind is decided by its ending AND its first bytes (one ranged read of 1 KB): a picture or a video (the MEDIA_TYPES), a PDF
  (`%PDF-`), anything else a file to download (a name that lies is a file too). The answer is the same JSON line as show_media's, with
  kinds `pdf` and `file` and `where` (`shared/media.ts`); the page draws a card for each.
- **Serving** (`/agentic/media/<id>`, the same owner check): the bytes come from the CRM through the Server, never by the CRM's own link. A
  picture, a video or a PDF is copied to `<agentic>/media-cache` (a day, 2 GB in all, 500 MB each; the oldest go first; only files of its own
  are ever removed) and served AS IT ARRIVES, with Range (a video plays and seeks within what has come; a range far past it, like a video's
  index at its end, is one ranged read of the CRM, at most 8 MB); a size the CRM does not say is answered once it has all come; one too large
  to keep is read from the CRM range by range. A PDF and any other file are only ever downloads (attachment), another file as
  application/octet-stream with no range; pictures and videos inline; all with nosniff and a sandbox CSP.
- **PDF pages** (`/agentic/media/<id>/pdf` -> {pages}, `/pdf/<n>?w=` -> that page as a JPEG): drawn on the Server by Windows' own PDF reader
  (Windows.Data.Pdf from Windows PowerShell, `pdf-pages.ts`; no new package: pdf.js is Shubham's call, Lead 13 Nov), one PowerShell at a time
  for the whole app, the page asked for and the next two in one run, at one of PDF_WIDTHS (480 ... 4320; the screen's width in device pixels,
  2.5x of it when zoomed in), the longer side at most 8192, JPEG (a fifth of a PNG's bytes on a real scanned page, as readable). Windows draws at
  the screen's scale (150% on the Server): measured per run by a 100-pixel probe and asked for that much less. Not on Windows: 501, and the
  card offers the download only. A PDF Windows cannot read: 422 in words.
- **Tests:** `crm-files/find.test.ts` (matching, the fake CRM), `agentic/media-crm.test.ts` (kinds, refusals, serving as it arrives, Range,
  the copy, the PDF routes), `agentic/pdf-pages.test.ts` (the queue; on Windows the real reader on a PDF made in the test), `shared/media.test.ts`,
  `agentic/index.test.ts` (the tools through the MCP shim), `src/chat/media-wiring.test.mjs`.

## F-056: the task list (agentic/tasks.ts)

The Tasks page (DESIGN.md › Tasks) and every chat share one list of tasks, kept by the hub. Types:
`shared/tasks.ts` (`Task`: id, text, done, createdAt, updatedAt, doneAt, deletedAt, `by` {kind
`you`|`agent`, name, floor}).

- **The store** is `TaskStore` (`tasks.ts`): `list({status, query, limit})` (newest first, never the
  deleted), `counts()`, `get(id)` (a deleted one too), `add({text, by, id?})`, `update(id, {text?, done?,
  deleted?})` (404 `No such task`; `deleted: false` brings one back) and `onChange(listener)`. Nothing
  outside `tasks.ts` knows where tasks are kept, so a hosted store (a Supabase table with id uuid, text,
  done, created_at, updated_at, done_at, deleted_at, by_kind, by_name, by_floor) can implement the same
  interface and be chosen in `createAgentic`; `onChange` is there so that one can tell about changes
  other devices made.
- **The file store** (`createFileTaskStore`): `<state>/agent/agentic/tasks.json` as `{tasks}`, written
  whole with `writeAtomic` after every change; a corrupt file is renamed `.corrupt-<ms>` and the list
  starts again; rows are checked as they are read (odd ones left out, missing parts filled in). Text is
  trimmed, 1 to 2000 characters (400); at most 5000 tasks (409). `createdAt` is strictly increasing
  (`max(now, newest + 1)`), so two adds in one millisecond keep their order. A deleted task is kept 30
  days (dropped the next time the file is written after that), so Undo works. An `add` with an `id` already
  used (8 to 64 of `A-Za-z0-9_-`, else 400) answers with that task and changes nothing: the page's retry
  after a lost answer can't add twice.
- **Routes** (`/agentic`, not `local`: a member passes them on to the hub, 503 when it can't): `GET /tasks?status=open|done|all&q=&limit=`
  → `{tasks, counts}` (counts of the whole list, whatever the filter), `POST /tasks {text, id?}` → `{task}`,
  `PATCH /tasks/:id {text?, done?, deleted?}` → `{task}` (400 for nothing to change), `DELETE /tasks/:id`
  (a soft delete) → `{task}`.
- **Events:** every change is one `{t:'tasks'}` to every page's events socket and every member's
  subscription (a member re-emits it to its own pages). It carries nothing: a page asks for the list.
  Reading, and a change that is refused, ping nothing.
- **Tools** (`tools.ts`, run on the hub like the memory's): `task_add {text}` (added as that chat's agent:
  `by` has its name and floor; the same open task added within 10 minutes answers `{id, note}` instead of a
  second one), `task_list {status?, query?, limit?}` (open by default, 30, at most 100; each with its id,
  text, done, when and who added it, plus the counts), `task_update {id, done?, text?, delete?}`. A chat's
  brief (`briefs.ts`) says when to use them.
- **CRM goals as tools** (`crm-goals.ts`; `crm_whoami`, `crm_members {query?, limit?}`, `crm_goals {status?, assignee?, query?, limit?}`, `crm_goal_add {title, description?, priority?, dueDate?, assignees?, status?, parentGoalId?}`, `crm_goal_update {id, title?, description?, status?, priority?, dueDate?, assignees?}`): the CRM Goals page's own routes (GET/POST `/v1/org/goals`, PATCH `/v1/org/goals/:id`, `/v1/org/members`, `/v1/auth/me`) through the CRM proxy, so a goal is by whoever is signed in to the CRM on this PC (the owner): `ADMIN_TOOLS` + `NEEDS_SERVER` like the task tools, never the fast stand-in's. Organisation (General) goals only, assigned to him unless named; vocabulary is the CRM's (todo | done | abandoned; low | medium | high | urgent; `dueDate` a day, `today` or `tomorrow`); the same goal added within 10 minutes is added once; no delete (abandoned takes a goal off the board); the CRM's refusal comes back in its own words, a missing sign-in is a plain 409 and nothing is sent. Replaces the scyramp-ai-ship `crm_goal_*` for the Goals page (the old tools' retired statuses in-progress/review, boards by scope and a hard delete are not carried over).
- **CRM reads as tools, slice 1** (`crm-reads.ts`, `crm-catalog.ts`, `crm-scopes.ts`, `crm-call.ts`, generated `crm-routes.ts`; `crm_scopes {query?, type?, limit?}`, `crm_board {targetType?, targetId? | name?, limit?}`, `crm_catalog {query?, paths?}`, `crm_query {path, params?, fields?, limit?}`): read only (GET), by the CRM sign-in of this PC, `ADMIN_TOOLS` + `NEEDS_SERVER`. `crm-routes.ts` is the CRM's own `/v1/org` route list read from `sam-crm-be/routes/orgRoutes.js` by `agent/scripts/gen-crm-routes.ts` (it records the CRM commit; run it again when the CRM adds a route); a path that is not in it is refused before anything is sent. `crm_query` never returns what holds passwords, keys or AI costs (email and Vercel accounts, AI, upload token, usage, subscriptions, model settings): refused by path, and any field named like a password/token/key/cookie is `[hidden]` in a row. Money (ledger, transactions, bank, invoices, payments, quotes) is readable. Boards: `mine` (assigned to the signed-in person), General, a service (`target_type` service + `target_id`) or a project (`project_id`), by id or by a name that is exactly one board's (unknown or ambiguous is refused).
- **CRM writes as tools, slice 2** (`crm-write.ts`; `crm_write {method: POST|PATCH|PUT, path, body?}`, and `targetType`/`targetId`/`targetName` on `crm_goal_add` and `crm_goal_update`): `crm_write` is a production write to any route in `crm-routes.ts` that `crm-catalog.ts` allows, as the CRM sign-in of this PC (`ADMIN_TOOLS` + `NEEDS_SERVER`); it never deletes, never touches money (ledger, transactions, recurring transactions, bank statements and accounts, invoices, invoice builders and templates, payments, pillar pay, scopes of work: wherever they sit in a path), people's access or attendance, or passwords and keys; those are listed for Shubham's decision (crm_catalog marks each route "not offered"). A path the CRM does not have, a path part or a body key ending `_id`/`Id`/`_ids`/`Ids` that is not an id (a name), and a body over 50,000 characters are refused before anything is sent. The same POST (path and body) within 10 minutes is sent once; the answer is shortened and any password/token/key-named field in it is `[hidden]`; the log says only "wrote to the CRM". Goals on a board: a service is `target_type` service + `target_id`, a project is `project_id` (General is `target_type` organization), found by id or by an exactly-one name from the CRM's own lists; the duplicate guard also keys on the board.
- **Goals on mobile: use the API** (`shared/goals-on-phone.ts`, `assistant-settings.ts`, `ui-bridge.ts`, `src/overlay/ui-link.ts`, `GET|PUT /agentic/assistant-settings`; Settings › Assistant): the overlay Assistant on a PHONE adds, changes and lists CRM goals with `crm_goal_add`, `crm_goal_update` and `crm_goals`, and does not drive the CRM's Goals page. A page says whether it is a phone (the overlay's own rule, narrower than 640 px) in the state it reports; the bridge keeps it per page and `onPhone()` says it for the page a call would drive. With the setting `goalsOnMobile` on (the default; one small file `assistant-settings.json` on the hub, changed by the Settings row), `ui_control` `crm_goto` to `goals`, `goals/<id>`, `tasks` or `goals-2` and `ui_invoke` of a module or handler with `goal` in its name are refused with 409 BEFORE anything reaches the screen, the answer naming `crm_goal_add`, `crm_goal_update` and `crm_goals`; every `ui_*` call to a phone also carries `goalsApi: true`, and the page then refuses `click`, `type`, `key` and `invoke` while the CRM is on its Goals page (CrmApp writes `data-crm-route` on its box; the driver reads it). `ui_screen`, `ui_modules`, `goto` and every other page stay open. A PC is never refused, and with the setting off neither is a phone. The Assistant's brief says so (`BRIEF_VERSION` 8 to 9, so an Assistant with the old brief is given the new one when the overlay opens).
- **The Assistant's tool list at an Update** (`tools-seen.ts`, `mcp-shim.ts`, `GET /agentic/mcp/tools`): a chat's MCP process (`mcp-shim.ts`, started by claude with the chat) read `TOOLS` once when it started, claude listed the tools once, and the chat host keeps the chat through the agent's restart, so a tool added by an Update (the `crm_` tools of build 1108) never reached a chat started before it. Now the shim of a full toolset asks the agent for the current list (`GET /mcp/tools?given=1`, with the chat's key, never from a page) at `tools/list`, keeps it for its own `tools/call` check, declares `tools.listChanged`, and every 30 s asks for the list's stamp (`?stamp=1`; a short hash of `TOOLS`) and sends `notifications/tools/list_changed` once per change. The agent writes down which stamp each chat's shim was last given (`chat-tools.json`, kept 200). A shim from before this (never asks), or one claude does not re-ask, is seen as behind: after the agent has been up 120 s (`toolsRefreshGraceMs`), every 60 s, the Assistant's chat only (the Orchestrator duty) is restarted by `restartChat` (told `/exit` while idle, nothing killed, no unsent text in its box, its conversation resumed with the new process), once per list. `SAD_ASSISTANT_TOOLS_REFRESH=0` or an `assistant-tools-refresh.off` file in the agentic folder switches that off. An agent from before this has no route: the shim keeps its built-in list and says nothing. The fast Assistant's process (`SAD_TOOLSET=fast`) is unchanged.
- **The page** (`src/tasks/`): `store.ts` keeps the hub's list as last seen (the newest 300 are kept in
  `localStorage` `sad-tasks-cache`, so the tab opens with a list on screen) and an outbox (`sad-tasks-outbox`) of
  what the page asked for and the hub hasn't confirmed: `add` (with the id the page made) and `patch`
  ops. What is shown is `deriveTasks(server, outbox, ghosts)` (`shared/tasks-model.ts`): nothing is rolled
  back by hand, a confirmed or refused op leaves the outbox and the view is worked out again. The outbox is
  sent in order; a failure that `retryable(status)` (no answer, 5xx, 408, 425, 429, 401, 403) keeps it and
  tries again after 2, 5, 10, then every 30 s (and on `online`, and when the tab is shown again); one the hub
  refused (400, 404, 409...) is dropped (a toast, except a 404 on a change). The list is asked for again
  after the events socket's `tasks` (`useTasksSignal` in the Agents store, which also changes when the socket
  reconnects), when the tab becomes visible, and every 45 s as a safety net; an answer that a confirmed
  change overtook is not believed. A draft in the capture field is kept in `sad-tasks-draft`.
- **Tests:** `tasks.test.ts` (the file store), `taskroutes.test.ts` (the routes, the ping, the chats' tools
  and their key), `team.test.ts` (the laptop through the hub, and the hub out of reach), `index.test.ts`
  (the tool list), and in `shared/`: `tasks-model.test.ts`.

## F-054: the CRM as a page, built into the app (crm-host/, agentic/crm.ts, agentic/crmproxy.ts, src/crm/)

The CRM (sam-crm-fe, a Next 15 app) is compiled into the page and shown at `/crm` and on Alt+B; its backend is
reached through this PC's agent, with this PC's CRM session. The CRM's own website in a frame is the second
mode, a setting the hub keeps. Types: `shared/crm.ts`. Shubham's words: the CRM inside the build, not an iframe;
"it has to load fast"; it was already done in agentic-claude-manager (its `vite.config.ts`, `crm-shim/`).

- **The compile** (`crm-host/vite-plugin.ts`, first in `plugins`). The source is `SAD_CRM_SRC` or `../../sam-crm-fe/src`
  from Dev (read in place; both repos stay read-only). `SAD_CRM=off` leaves it out (`virtual:crm-app` is then a stub
  and the page says so); `SAD_CRM=required` (Publish) fails the build when the source is missing; otherwise it is in
  when found. In the CRM's files only (importers under the source): `@/` is rewritten to `@crm/` in memory (Vite's own
  alias plugin would take `@/` for this app's `src`; `@crm` is an alias of the CRM's source); `next/navigation`,
  `next/link`, `next/dynamic` and `next-themes` resolve to `crm-host/shims/*.tsx` (forward-slash ids, so there is one
  module instance); `lucide-react` is a generated shim with an explicit export list (the names the CRM uses, and
  `Github`, drawn locally: lucide 1.x dropped brand icons); `framer-motion` is `motion/react`; a bare import is resolved
  from this project (the CRM has no `node_modules`). `config()` defines `process.env.NEXT_PUBLIC_API_URL` as
  `/agent-api/agentic/crm-proxy` (the CRM adds `/v1`) and the other `NEXT_PUBLIC_*` it reads, adds the source to
  `server.fs.allow`, and raises `chunkSizeWarningLimit`. `virtual:crm-app` exports `CrmApp` (or null) and `bundled`.
  `crm-host/` is outside `src/`: it is not type-checked or linted (`tsconfig.node.json` includes only the plugin,
  `.oxlintrc.json` ignores `crm-host/**`).
- **`CrmApp`** (`crm-host/CrmApp.tsx`, a chunk of its own with `crm.css`): the CRM's root providers (react-query,
  tooltip, toaster, org, permissions), its router, and its own `app/(crm)/layout` (sidebar, header, auth guard) around
  a `Screen`. `crm-host/routes.tsx` lists the CRM's screens as lazy chunks (`matchCrmRoute`). `bridgeSession` sets the
  CRM's `crm_logged_in` hint (its `getToken()` answers null without it) while rendering. The CRM's portals go to a host
  div in `.crm-app` (`window.__CRM_PORTAL__`). `ThemeBridge` keeps the app's `data-mode` and the CRM's `dark` class and
  `localStorage.theme` one. A page that throws takes only itself down (`PageBoundary`). The box `.crm-app` is `overflow-hidden` and the CRM scrolls in `[data-crm-scroll]` inside it, with the portal host beside that element, not in it: a fixed element inside a scrolled, transformed box is placed against the content, so with the box as the scroller the sidebar and any dialog opened after scrolling landed off screen (F-061 found it on the Usage page; `aside.fixed` and the `.min-h-screen` rule are sized to the box, not the window). `crm.css` is a Tailwind v4
  sheet (`@reference` to the app's, `@source` over the CRM's files); `.crm-app` re-points this app's tokens to the CRM's
  palette and has `transform: translate(0)`, so the CRM's fixed sidebar and overlays are placed in its box.
- **The router** (`shims/navigation.tsx`): the CRM's address is a path and a query in state, not the browser's (the app
  owns `/crm`): `useRouter` (push, replace, back, no-ops for the rest), `usePathname`, `useSearchParams`, `useParams`,
  `redirect`. Where it was left is kept in `localStorage` (`sad-crm-last-route`), never a sign-in path. A CRM route
  asked for with `window.open` or `<a target=_blank>` is taken while the CRM is on screen. The CRM's guard sends a
  visitor it can't use to `/login` without rendering the page, so the router itself calls `onNeedSignIn` for `login`,
  `signup` and `forgot-*`.
- **The proxy** (`agent/agentic/crmproxy.ts`, `createCrmProxy({file})`; the file is `<state>/agent/crm-session.json`).
  `session()` is `{signedIn, name, username, expiresAt}` from the session file (7 days from `signedInAt`, `SESSION_MS`);
  never its cookie. `handle(req, res, sub, search)` forwards to the CRM's own origin only (a path that leaves it is a
  400): 401 with no session; OPTIONS answered 204; GET, HEAD, POST, PUT, PATCH and DELETE (405 for the rest). Not passed
  on: hop-by-hop headers, `host`, `origin`, `referer`, `content-length`, `accept-encoding`, `cookie`, `x-csrf-token`,
  `x-sad-token`, `x-sad-chat-key`, `sec-*`. The body is held whole (at most 25 MB, else 413: a CSRF retry sends it
  again). For a mutating method the CRM's CSRF pair is made: `GET /v1/auth/csrf-token` with the session (kept in memory
  per cookie), then `x-csrf-token` and the `crm_csrf` cookie; a 403 that mentions csrf is mended once. Not passed back:
  hop-by-hop headers, `set-cookie`, `strict-transport-security`, `content-security-policy`, `x-frame-options`, the
  cross-origin policies, `access-control-*`; `Cache-Control: no-store`; the body is streamed; an unreachable CRM is a
  502 naming the host and the cause. The cookie, the CSRF token and the session are never logged and never in an answer.
  It is an `ApiMount` `raw` route (`agent/api.ts`: an optional `raw?(rest, url)` hook before the JSON handling),
  `/agentic/crm-proxy/*`, local to this PC (not passed to the hub: each PC has its own session).
- **One wait for every call to the CRM (F-371, 26 Nov 2026)** (`agent/claude/crm-cooldown.ts`). The CRM's firewall (an AWS WAF rule, 300 requests a minute for ALL callers together) answered 429 to everyone and counts what it blocks, so
  a caller that asks again at once keeps it shut, and this app was one: every reader of the CRM drive that met a refusal asked two or three more times, a dozen sessions polled `claude-access/me`, and each conversation copy asked again.
  Now ONE module-wide cooldown: TWO busy answers (429 or 503) within 10 s from at least TWO DIFFERENT paths (a path without its query or ids; one route's own 503, such as an AI or email provider the CRM relays being down, is not the CRM's
  trouble and stops nothing; a firewall storm answers every path and starts it at once) mean no call to it is sent until a time T (its `Retry-After`, seconds or an HTTP date, clamped to 1 s .. 5 min; else 30 s, doubling for each further 429
  that comes after a wait, to 5 min; the probe that follows a wait is judged alone: one busy answer restarts the wait, doubled). A busy answer for a request that STARTED before the last wait ended (a slow one, in flight) is ignored: it
  cannot double a wait it was not part of. The sign-in route `/v1/auth/login` is OUTSIDE this wait both ways (the CRM's login limit answers 429 per ACCOUNT, so a stranger who knows a username could otherwise stall every CRM call of the app and
  slip past the app's own five-a-minute throttle): this wait never gates it and what it answers never starts or ends this wait; `/v1/auth/me` and the others are gated like any path. But a sign-in that is outside every wait and uncounted when busy would
  let a visitor, a CRM-page call through the proxy or a stale-password retry loop send unlimited calls to a CRM that is answering busy (and the firewall counts what it blocks), so sign-in has a wait of ITS OWN, a separate instance (`crmLoginCooldown`,
  `withCooldown(f, cd, login)`: which cooldown is asked is the only difference): ONE busy answer from the one path starts it, 10 s doubling to 60 s (its `Retry-After` is honoured up to 60 s), any other answer (a 401 too) ends it and starts over, one
  sign-in probes after the wait and the rest are answered locally; it never touches the global wait and the global wait never gates it (about six sign-ins a minute at most in a storm; one log line at its start and one at its end,
  "sign-in calls"). Every call before T is answered at once, locally, with a 429 (an empty JSON body and a `Retry-After`, header `x-sad-cooldown: 1`), so each caller says what it already says for a CRM refusal, and NOTHING goes over the
  network. After T ONE call goes out as a probe and the rest are answered locally until its answer comes. Any answer that is not 429/503 (a 2xx, but also a 401 or a 404: the CRM is answering) ends it; a 401 is never a cooldown. One log
  line when a wait starts and one when it ends (`crm:`), never one per call. The three files that fetch from the CRM go through it (`claude/crm.ts` call(), `agentic/crmproxy.ts`, `agentic/views.ts`), and a test pins that no other file of
  the agent names a CRM path and fetches. The CRM drive (`crm-files/service.ts`) serves its last listing during the wait (or the calm "The CRM is busy for a moment" when there is none) and does not ask for the upload token; a 429 or 503 is
  that calm sentence, not "refused (429)"; the conversation copies log nothing per chat meanwhile. The app's own sign-in says a CRM 429/503 is "busy", never "wrong password", and does not count it toward the five wrong tries a minute.
  The firewall's ceiling itself is an AWS setting and not this app's. Tests: `claude/crm-cooldown.test.ts`, `claude/crm-cooldown-wiring.test.ts`, `crm-files/crm-cooldown.test.ts`; tests that make a CRM answer 429/503 on purpose end the
  cooldown before each test (`crmCooldown.reset()`).
  **A failed listing of the CRM drive is remembered (F-372, 26 Nov 2026, the retry-storm audit)** (`agent/crm-files/service.ts`, `LISTING_RETRY_MS`): the drive's listing (`org/hierarchy-access/me`, `org/projects`, `org/files?all=true`) used to be asked
  again by the very next reader after a failure (the conversation copies every 5 s for each chat with a part due, the pins and the local sync every minute, the spool, the pages), 2-3 calls each time, which the cooldown above does not stop for a
  500/502/504, a timeout or one route's 503. Now after a failed listing the CRM is not asked for another for 5 s, then 15, 45 and 60 s (the last repeats); readers get what they got before (a listing not older than 5 minutes is served, an older
  one says the same failure again at once) and the CRM gets no calls. A listing that works, a change made here, a person's own "Try again" on a kept save, or being signed out ends it. The F-371 cooldown still comes first.
  The audit itself (every retry against an outside service, with the rows that still need a wait): `C:\saw\retry-audit-agent5-20261126.md`.
  Every wait here is kept as an absolute time, so each is clamped against a clock set back (Agent 14's note): a wait further off than its own maximum (the cooldown's cap, the drive listing's 60 s, the old usage reporter's 30 minutes) is the clock's
  doing and has ended; the drive's remembered failure also ends at a sign-out or a sign-in; the OpenCode event stream's sleep ends at once on an abort.
- **Routes** (`/agentic`): `GET /crm?origin=<the page's origin>&fresh=1` -> `{mode, url, check}` (`mode` is `bundled`, the
  default, or `frame`; `url` and `check` are for the frame way: the check of the address, kept 30 s per address and
  origin unless `fresh`; both null while there is no address); `PATCH /crm {url?, mode?}` (400 for a bad address or a
  mode that isn't one of the two); `GET /crm/session` (local) -> the session's `{signedIn, ...}`. Settings are kept
  whole in `<state>/agent/agentic/crm.json` as `{url, mode}` (`createCrmStore`: `get()`, `set(patch)`).
- **The address** (`crmAddress`, for the frame): `new URL(..).toString()` without `#...`: https only (http for
  localhost, 127.0.0.1 and [::1]), no user name or password, at most 300 characters; a bare host is taken as https; empty
  or null clears it. **The check** (`checkCrm(url, {app, fetch, timeoutMs})`): one GET (redirects followed, the body
  cancelled, 8 s) and a `CrmCheck` {ok, reason, status, message, header, ms}; reasons `dns`, `cert`, `refused`,
  `timeout`, `network`, by status 402 or `x-vercel-error: DEPLOYMENT_DISABLED` is `disabled`, 404 `notfound`, other
  4xx/5xx `status`, and `framing` when `X-Frame-Options` is DENY or SAMEORIGIN or a CSP `frame-ancestors` list leaves
  the app out. Run against the real sites on 2026-10-31: scrm/sam/sam-crm-fe `disabled`, crm `dns`, bcrm `cert`, the
  CRM backend `framing`.
- **The page** (`src/crm/`): `CrmHost` (eager: Alt+B in the capture phase so the terminal can't stop it, and the
  keep-alive; two sizes of one overlay: on `/crm` the rectangle of `<main>` kept by a ResizeObserver, on `/crm?full=1`
  the window), `CrmFrame` (lazy: the modes, `SignInCard`, `AddressCard`, `Frame`, the corner `Pill`), `Bundled.tsx`
  (`BundledCrm`: the `virtual:crm-app` import is a lazy chunk, loaded on the first open; `NotBuiltIn` when the build
  was made without the source), `data.ts` (`useCrm`, `useCrmSession`). Alt+B (`isCrmShortcut`: the physical B key with
  Alt alone) from anywhere else remembers the address in `sessionStorage` and goes to `/crm?full=1`; from the full window
  it goes back to what was remembered (`leaveTarget`); on the CRM page it goes full window and back. The CRM is let go 10
  minutes after the page was left. `SignInCard` posts the Devices sign-in (`claudeSignIn`: the password goes to the
  agent, which keeps only the session); `onNeedSignIn` swaps the CRM for it, and signing in remounts the CRM.
- **Publish and the build** (`agent/scripts/publish.ts`, `agent/build.ts`): the page is compiled on the hub PC from the
  checkout beside Dev; the build repo gets only `app/`, so a build needs neither `sam-crm-fe` nor the CRM's packages and
  its `package.json` has only the runtime ones. Publish stops before the checks, with a sentence, when `crmSourceDirs(DEV)`
  is empty, builds with `SAD_CRM=required` and prints the CRM's commit; `devFingerprint(dir, git, also)` hashes the CRM
  source's commit and changes too (a folder git can't read adds nothing), so a change there is something new.
- **Measured** (the published build, run from its stage folder through its own page server on this PC, headless Chrome,
  a stand-in CRM backend): the build output 51 files and 2.41 MB without the CRM, 486 files and 16.38 MB with it; what the
  page loads at start 1030 KB raw / 311 KB gzip before, 1046 KB / 322 KB after; the CRM's stylesheet 275 KB (37.5 KB gzip);
  first open to the CRM's first screen 792 ms, after a reload 723 ms with no JavaScript downloaded, back after leaving
  about 84 ms, with the CPU slowed 4x 1.38 s; a crawl of the 87 CRM screens that need no id in their address: all open.
- **Not checked:** the real CRM backend with a real session; a real phone over Tailscale; a hardware keyboard on Android.
- **Tests:** `crm.test.ts` (the address, the file and the mode, the headers matrix, the check against stand-in sites, the
  routes through the API), `crmproxy.test.ts` (the session file as the Devices page writes it, who is signed in and
  signing out seen at once, a call with the session and the page's own credentials and origin left behind, the CSRF
  pair fetched once and mended once, the CRM's answer as it is including a file byte for byte, a path that can't name
  another host and 401 with no session, the app's token and origin rules and a 502 that names only the host),
  `shared/crm-nav.test.ts` (the key, the addresses, where leaving goes), and in `build.test.ts` the fingerprint with
  the CRM and `crmSourceDirs`.

## Claude subscription failover and switch (claude/failover.ts, the switch in claude/index.ts)

Built 2026-10-31. A task Shubham set, not a numbered feature. The CRM keeps two Claude
subscriptions for the office, "Office 2(Jagtap)" and "Office 1", and puts each person on one
(F-007). Shubham's choice: stay on Office 2 until its weekly limit is used up, then carry on on
Office 1 by itself and tell him; and a switch he can make himself on the page (This PC › Which
Claude subscription). Everything below is reads, except one write.

- **The one write** (`claude/crm.ts` `moveMeTo`): `PUT /v1/org/model-settings/<the signed-in
  person's own user id>` with `{"subscription_id": "<uuid>"}` (sam-crm-be
  `userModelSettingsController.js` `setModelSetting`, `routes/orgRoutes.js:352`). Only that field
  changes (their model and effort stay); a disabled subscription, or one that is not the office's,
  is a 400 with the CRM's sentence. It is for the CRM super admin only (`lib/superAdmin.js`: the
  user ids in the CRM server's `CRM_SUPER_ADMIN_USER_IDS`); anyone else gets 403 "Only the super
  admin can assign models" and the page says so. Every state-changing `/v1/org` request needs the
  CRM's double-submit CSRF pair (`middleware/csrf.js`): `GET /v1/auth/csrf-token` → `{csrfToken}`,
  sent back as the `crm_csrf` cookie and the `x-csrf-token` header. The function takes no user id
  (the path is always the session's own), sends nothing but the subscription (no cap, no model, no
  office default), and refuses anything that is not a UUID before a request leaves.
- **The reads.** `GET /v1/org/claude-subscriptions` (super admin: id, name, the token's last four
  characters, disabled, the default weekly cap), `GET /v1/org/model-settings/me` (which one the
  person is on, and their cap and share there) and `GET /v1/org/christopher-usage?days=1` (super
  admin; only the subscriptions' own weekly readings are used, and it is asked for at most every
  5 minutes: it is heavy for the CRM). The CRM tells a person's weekly cap only on the
  subscription they are ON (their cap on the other lives in a table nothing reads back), so for
  the other one the page shows what the app last saw there (`seen` in `claude-switch.json`), else
  the subscription's default, and says which. Before a switch it warns when the cap there is lower
  than on the subscription being left.
- **What counts as a week used up** (`claude/limits.ts`). Claude's own refusal row in a chat's
  transcript: an assistant row with `isApiErrorMessage: true`, `error: "rate_limit"` and
  `quotaLimits.status: "rejected"`, whose `quotaLimits.rateLimitType` names the window:
  `five_hour` (the "session" limit: back in hours, so it NEVER switches by itself; the page
  offers "Switch now"), `seven_day` and the per-model `seven_day_opus` / `_sonnet` /
  `_overage_included` (a week: counts), `overage` and anything else (credits, a spend cap:
  ignored). The sentence is read only for a claude without `quotaLimits`, and only when it starts
  the row's text: the same words quoted in a tool result, a user message or an assistant's
  explanation (this repo has several) never count. A row older than the token in use, or than the
  chat's own start, or whose window is over, is ignored. `claude/rowwatch.ts` follows every
  running chat's transcript every 2 s for these (agent/agentic keeps no always-on observer): from
  a little before the end of the file when a chat is first seen, byte-exact lines, never throwing.
- **One sign is a suspicion** (`claude/failover.ts`). A weekly refusal from one chat makes the app
  ask the CRM at once. It switches when the CRM agrees (the credential answers 403
  `WEEKLY_CAP_REACHED` or 409 `SUBSCRIPTION_DISABLED`), or a second chat says the same, or the same
  chat is refused again a minute later. The CRM alone (the hourly check) needs the same codes
  twice, 40 s apart. While it confirms, the token stays (it is not taken out as in F-007). Other
  CRM answers (Claude turned off by the admin, none assigned) are not its business: the token
  comes out as before. The CRM's own share cap counts only usage that Christopher builds report,
  and this app reports none, so for work done in these chats the chats' own rows are the main sign.
- **Safeguards in `switchTo`** (so no caller can get around them): not when switching by itself is
  turned off (the page's toggle, kept in `claude-switch.json`); not within 24 hours of the last
  switch it made by itself; never back onto the subscription it left before that one's week is
  back (claude's reset time, else the CRM's reading, else a week); never onto one whose week reads
  100% with its end ahead, nor where the person's share is seen used up. A switch by hand is
  allowed past the last two, with a warning. If the CRM already has the person on the target
  (another PC moved them) no write is made, only the token is fetched.
- **After the move**: `GET .../mine/credential` for the new token, which goes into
  `CLAUDE_CODE_OAUTH_TOKEN` as in F-007 (a token set by something else is left alone, and said).
  If the CRM gives no token for the new one either, the move stands, the token comes out, and the
  app stops (below). Then ONLY the chats that hit the limit (rows in force) are restarted, one after
  the other, 2 s apart: an idle chat is told `/exit` and ends itself, so nothing is killed; one that
  does not end in 15 s, or is at a menu or mid-turn, is stopped the app's usual way (`restartChat`,
  `agentic/index.ts`: `stopAt`, then `openChat`, resuming its conversation on the token read
  afresh). Each is then typed "[message from the app] Your Claude subscription was switched from X
  to Y because ... Your conversation is kept. Please carry on where you left off.", once it is idle
  and 5 s after its start, and checked to have reached its transcript (typed once more if not).
  Chats that were still working keep the old token; one that hits the limit later holds an older
  token than the one in place, so it is restarted the same way and never causes a second switch.
  Hub only: a member PC's chats are restarted by its own agent.
- **Telling Lead.** Every switch, by itself or by hand, is typed into Lead's chat on floor Final as
  "[message from the app]": from, to (names and last four characters), why, which chats were
  restarted or could not be, which still run on the old token, the cap warning, and "No reply
  needed." A stop is told once, not again every hour.
- **When it stops.** The other subscription is also used up, or its token is refused, or the
  account may not switch, or there is no single other subscription: nothing more is switched, the
  page shows the plain reason (`ClaudeSwitchInfo.watch` 'stopped'), Lead is told once, and the app
  stays stopped until the week it is waiting for is back (at most 6 hours per stop). The CRM's own
  no then applies as it always did. A CRM that cannot be reached is not a stop: it tries again in
  5 minutes, up to three times. A switch by hand lifts a stop.
- **State** `<state>/agent/claude-switch.json` (mode 0600; the person's, forgotten at sign-out and
  when someone else signs in): `auto`, the log (the newest 100: when, by itself or by hand, from,
  to, why, the chats restarted, the warnings), since when the person is on their subscription, the
  last switch made by itself (for the safeguards), the caps seen. No token, cookie or password:
  names and the last four characters only, in it, in the log (`agent/logs`) and in what Lead is
  told. Anything token-shaped in a sentence is replaced by `[token]` before it is written.
- **Safe to run.** It all runs from events and timers inside the agent, where an uncaught error
  would end every chat: all of it is caught and logged. Without a CRM session, or with a token the
  app did not put in, it does nothing. `status()` never asks the CRM (the page reads it every few
  seconds); opening the panel and its Refresh do.
- **API.** `POST /agent-api/claude/switch/refresh {readings?}` and `/switch/auto {on}` →
  `ClaudeInfo`; `/switch/preview {to}` → `SwitchPreview` (the warnings, and the running chats that
  would restart, ticked by default when they hit the limit or are idle); `/switch {to, restart:
  [chat ids]}` → `{ok, message, restarted, failed}` (`ok: false` is not an HTTP error: the message
  says why). `ClaudeInfo.switch` (`shared/claude-switch.ts`): `allowed`, `note`, `choices` (name,
  last four characters, active, disabled, the week, the cap and where it comes from), `current`
  with `since` and who switched, `log`, `auto`, `watch`, `readAt`. Beside them, in the Agents
  API (same token as every agentic route): `POST /agent-api/agentic/floors/:floorId/agents/:agentId/restart`
  → `{sessionId, restarted}`, which restarts that agent's chat the way a switch does (`restartChat`:
  `/exit` first, resumed on the token in place now); `restarted: false` when its chat is not
  running on the hub. A member's call goes to the hub.
- **Not yet / not done:** writing a cap (it is not the person's own assignment: Shubham raises his
  cap on Office 1 on the CRM's Code › Usage); a member PC restarting its chats from the hub's
  switch; reading his cap on a subscription he is not on (the CRM does not give it).

## F-057: the live link (shared/live-socket.ts, link-state.ts, version-watch.ts, guard-note.ts, chat-resume.ts, src/lib/live/, agent/ws-live.ts, public/sw.js)

Built 2026-10-31 and 2026-11-01. Shubham: "we need a persistent connection between the server and my
phone so that I don't have to reload my page again and again."

- **What was broken.** Every socket of the page (the device state, the floors and live chats, a chat's
  conversation, a chat's terminal) was brought back only when its socket *closed*. A phone that locks,
  a VPN that drops or a path that goes quiet leaves the socket OPEN, without a FIN or RST, for minutes:
  the page showed old data and never came back. The wake-ups (tab shown, network back) only acted on a
  store already marked down; nothing sent a heartbeat, and the agent never dropped a client that had
  gone silent; a terminal took any drop for "the chat ended"; what changed while away (memory, tasks)
  was not asked for again; nothing told the person; after Update now the old page ran on; the service
  worker's offline page needed a tap.
- **One helper** (`shared/live-socket.ts` `openLive`, pure: the socket, timers and clock are passed
  in, so it is tested with fake ones; `src/lib/live/index.ts` binds it to the browser as
  `openChannel(label, options)`). A channel reconnects with a back-off of 250, 500, 1000, 2000, 3000
  and 5000 ms (±20 %), forever. A dead-but-open socket is found by a ping, `{"t":"ping","n":N}`, after
  20 s of silence (only while the page is shown; any message counts as life, so a busy socket is never
  pinged), 8 s to answer; the agent answers `{"t":"pong","n":N}` on every text WebSocket
  (`agent/ws-live.ts`, also a ping frame every 20 s and a drop of a client silent for 65 s). A
  handshake that hangs is given up after 10 s. When the page wakes (`visibilitychange` to visible,
  `pageshow`, `focus`, `resume`, `online`) every channel waiting reconnects at once, and every open one
  is checked with a ping that has 3.5 s to be answered; a timer that fires late says the page itself was
  paused, so it asks once more before giving up. `onOpen({again, awayMs})` is where a channel catches up;
  `retry(drop)` lets a channel end for good (a chat that ended).
- **The sign** (`shared/link-state.ts`, `src/lib/live/LinkBanner.tsx`, mounted once in `main.tsx`):
  nothing while the link is fine, and nothing for the first 2 s of trouble (1.2 s of the browser saying
  offline); then one small pill: "Connecting…" before any channel has been up, "Reconnecting…" while
  one that was up is down, "Offline" when the browser has no network. While the link is down the page asks
  the guard (`GET /guard/status`, every 2 s; absent without a guard) and says "The app is
  restarting|updating. Back in about N s." with Control and Backup page links (F-058); when the guard says
  the app is up and a channel is still waiting out its back-off, that channel tries at once.
- **A newer build** (`shared/version-watch.ts`, `src/lib/live/version.ts`): the page compares the entry
  script it was loaded with against the one in a fresh no-store `GET /` (every minute while shown, when it
  wakes, when the link is back, when a lazy chunk is gone). A different one: it reloads, but not while
  the person is typing in a field with text (it waits and asks again every 2 s), not while the page is
  hidden, and never twice in 30 s. A dev server or an error page names no entry: nothing happens. A
  text box that keeps its own draft writes it on the `sad:before-reload` event.
- **Catch-up**, per channel: the floors and chats socket gets the floors, the live chats and where they
  run from the agent on every connect, and after a reconnect every floor's memory counter is bumped (the
  Tasks tab looks again when the socket is up again); a conversation's feed gets `hello` (the end of the
  conversation) on every connect and `shared/chat-resume.ts applyHello` merges it with what is on
  screen (the older pages scrolled to stay, nothing shows twice, a replaced or cut file replaces it); a
  terminal is cleared and takes the agent's replay of the recent screen again, and only the agent's `exit`
  ends it; the Build page looks at once when the phone wakes. What was typed into a chat's box and not
  sent is also kept in the browser (`src/lib/live/drafts.ts`, 7 days, 20 000 characters), so a reload
  does not take it.
- **The old way** stays: `?live=old` (remembered in the browser as `sad-live`; `?live=new` returns) makes
  every channel run the code it had before, and shows no sign and no version watch.
- **Checked** in headless Chrome as a phone (412 × 915, touch, Android user agent) through a proxy that
  resets, stalls, goes mute or cuts, on build 2026.11.01-0116 and -0143's page against the current
  agent: a connection reset: the sockets are back in 0.4 s; a path mute for 45 s: the sign after 28.7 s,
  everything back 3.5 s after the path returned, every message of the conversation there once; a tab
  frozen for 40 s while the server gave up on its connections: back 1.2 s after thaw; a tab hidden for
  40 s: back 3.3 s after it was shown; offline: the sign after 1.3 s, gone as the network returned; a
  server restart: the sign after 4 s, back 4.6 s after the server answered (with `?live=old`: 25.7 s, no sign); a
  terminal on the Agents page: back by itself in 0.8-3.1 s and its size sent again (with `?live=old` it
  never came back); a newer build after a restart: the page took it by itself 2.7 s after the server
  answered, no reload loop, and the half-typed message was in the box afterwards. Not checked: a real phone, Tailscale and the gate.

### Order ob8ca: the reconnect on every open (shared/link-prefs.ts, feed-copy.ts, src/lib/live/prefs.ts, src/chat/link-sign.ts, feed-copy.ts, src/components/live-link-setting.tsx)

Built 2026-11-11. Shubham: "every time I am opening this app, there is a reconnecting that comes. Can something be done
when I install the app: a permanent socket between the phone and the overlay chat?"

- **Why it came every time** (measured in headless Chrome 157 against a synthetic agent, a 150 ms round trip added for the
  phone): Android pauses an app in the background and Chrome itself closes a frozen page's WebSockets as it comes back
  (all of them, 1006, with the server doing nothing); the chat said "Reconnecting…" the moment its socket dropped, until the
  new one's `hello`. A browser lets ONE WebSocket handshake to a server run at a time (RFC 6455 4.1: the page's 4-5 sockets
  came back one after another, the chat sometimes third); each reconnect cleared the floors store's `live` map, so for that
  moment the chat said "offline", "stopped" and "isn't running… Resume"; a page Android had dropped started with nothing
  (skeletons until the floors and then the chat had come: 2.5 s with the delay).
- **No web page can keep a socket while the phone has it paused**, installed or not (the service worker cannot hold one,
  and a push must show a notification). The Hey Chris app's `:voice` service could hold one (a foreground service may), at a
  battery cost; today it long-polls while live and polls every 5 min (15 min trickle) and opens its socket only while wanted.
- **The quick way** (`deps.quick()`, shared/live-socket.ts): a page that was frozen gets a new socket at once (no question to
  the old one); hidden 30 s and more, the old socket gets 1.2 s to answer, not 3.5 s; the first drop within 3 s of a wake-up
  reconnects at once (later ones back off as before); those reconnects go by priority, 40 ms apart, so the browser's queue
  follows them: the chat on screen (0), the floors (1), the rest (2), the device state (3); a ping after 10 s of silence
  with 5 s to answer (was 20 s and 8 s); a channel that finds its link dead makes every other one check its own at once.
- **The quiet sign** (`chatSign`): a small ring by the chat's name after 0.6 s, the words ("Reconnecting…", or
  "Connecting…" over a copy) only after 4 s; the pill at the top waits 5 s instead of 2 s for 15 s after a real return
  (hidden, frozen, back/forward cache, network back); the floors store keeps the chats' states during the reconnect.
- **The copy kept on the device** (`shared/feed-copy.ts`): the end of the last 6 chats shown (80 items, 200 000 characters at
  most, 7 days) and the overlay's own chat (its floor with only that agent), per person signed in here; the chat paints
  from it on the first frame and the server's `hello` replaces it in place; sending waits for that hello as before; the
  overlay opens its chat from it while the floors are on their way (never writing anything from it); signing out, a
  sign-in that ended or turning it off removes every copy.
- **Each with the way before** (Settings › Chats › Live link, `sad-link-prefs`): "Reconnecting… at once", "Check first",
  the copy off. `?live=old` still turns off all of F-057.
- **Measured** (the same rig, before → after): a wake-up after a freeze with the phone delay: the line "Reconnecting…" for
  0.8-1.7 s and the chat back 0.8-1.7 s after it (third in the queue at worst) → no line, no dot, the chat back in 0.57 s,
  first every time; the server dropping every socket: the line 0.8-1.7 s → a ring for 0.15 s; a 31 s app switch with a
  path that died silently: back 4.6 s after the return → 1.8 s; a page Android dropped, reopened: skeletons until 2.5 s →
  the chat on screen at 0.72 s, live at 2.4 s. The new build set to the way before measured as the old one. Not checked:
  his phone, Tailscale's own reconnect after sleep.

## F-058: the guard (guard.ts, guard/supervisor.ts, hub/keeper.ts, hub/external-servers.ts, proc-tree.ts, agentic/recover.ts)

Built 2026-10-31. The app was gone from 22:02 to 22:15 that night: the phone showed a dead page, and
Control by RustDesk was out of reach too, because hbbs and hbbr were children of the agent and went with
it. Shubham: "There has to be an auto-restart for the port and the app has to not just connect to the
port. It has to connect to the device so that I can do remote control even when there is a crash."
The old way (`Start.cmd`, its restart loop) is still there and still works; the guard is the new one.

- **What it is**: `node agent/guard.ts [--role hub]`, the one process that runs apart from the app. Four
  jobs: it keeps the agent running; it serves the page on 5173 itself, so 5173 never closes; it keeps
  the hub's hbbs and hbbr running in a process of their own; it is the only one of itself.
  `Guard.cmd` runs it in a loop (started again 2 s after it dies; exit 3 "a guard runs already" and 4
  "asked to stop" end the loop, exit 5 "I updated myself" starts it again at once). Output goes to
  `<state>/guard-console.log`, the agent's to `<state>/agent-console.log`.
- **Started** by the Scheduled Task `ShubhamAgenticGuard` (`Install-Guard.cmd`, no admin): at logon
  (10 s delay) and every minute, "ignore a new start while one runs", so a guard that is killed is back
  within a minute and there is never more than one. The Startup launcher `shubham-agentic.vbs` runs
  `Guard hidden.vbs` too, and so can anyone by hand (Christopher on 4740 ran the launcher at 22:15):
  a second guard finds the lock taken and exits with code 3, harmlessly. `Install-Guard.cmd -Remove`
  takes it all out and goes back to `Start.cmd`.
- **One only**: the lock is the listening port 21228 (`SAD_GUARD_PORT`) on 127.0.0.1, exclusive. The
  port goes with the process however it dies, so there is no lock file to go stale. The same port is the
  control API: `GET /status`; `POST /stop` and `POST /restart-agent` need `x-sad-token`;
  `node agent/guard.ts status | stop | restart`.
- **The agent** (supervisor.ts): started as `node agent/main.ts --app app` with `SAD_SUPERVISED=1` (so
  Update now works), `SAD_PAGE_SERVER=guard` (it doesn't open 5173), `SAD_RUSTDESK_EXTERNAL=1` (when a
  keeper runs) and `SAD_RESUME_CHATS=1`. The policy, tested with a fake clock and fake processes:
  start when nothing runs; *take over* an agent that answers although this guard didn't start it (the
  old loop's, or one that outlived the guard before this one): it is left alone and watched, and
  found once (one PowerShell call: the process that listens on 127.0.0.1:<API port> and is node running
  main.ts) so that its PID and start time are known, it is seen to go within half a second, and it can
  be ended by that PID; start again the moment it exits (the exit wakes the loop, no waiting for the
  next look); *hung* = it runs but its `GET /agent-api/health` (2.5 s limit) fails 8 looks in a row
  after its 90 s boot grace: ended and started again; a backoff for one that dies again and again (0,
  2, 5, 10, 20, 30 s; the count starts over after a minute up); exit code 75 (Update now) runs
  `Update.cmd` (10 minute limit; git runs with no prompt for a password, no credential window and a
  stall limit of 30 s, so it gives up rather than keep the app down), then starts at once; how long
  the update took is in `guard-console.log`. If the update changed the guard's own files it exits
  with 5 and `Guard.cmd` starts the new code, leaving the agent and the keeper running (the new
  guard takes them over).
- **Update now when the exit code is not seen** (`guard/intent.ts`): an agent the guard did not start
  leaves no exit code to read, and one that hangs on its way out has to be ended. For both the
  agent's own log says what it meant: `stopping: updating to the newer build` after the process
  started (today's `agent-YYYYMMDD.log`, and yesterday's across midnight). The update step then runs
  as for code 75, and an agent that has said so and stops answering is ended after 5 looks, not 8.
  An agent that went without saying it is only started again.
- **Outliving the guard**: the agent and the keeper are started *detached*. Node ties every plain child
  to a job object that ends it when Node exits, however Node exits (measured on 1 Nov 2026: a plain
  child is gone with its parent, a detached one is not), so without this the agent and RustDesk would
  go with the guard whenever it is killed, crashes or updates itself, and "the next guard takes them
  over" would never have anything to take over. `guard.test.ts › a guard that really dies` runs the
  guard in a process of its own and ends it: the agent goes on answering, the next guard takes it over
  by its PID and starts nothing; the test fails without `detached`.
- **The page, always**: `ui-server.ts` (the same code the agent used for 5173, with a `handle` hook) runs
  in the guard: the built page, `/agent-api` and its WebSockets forwarded to the agent under the same
  rules as before (the token only for the app's own page), plus `GET /guard/status`, which the guard
  answers by itself, JSON (`GuardStatus`: the agent's and keeper's state, restarts, `etaSeconds`, and
  `control`: the RustDesk link and the backup page's port). While the agent is down `/agent-api` is
  502 in its error shape and WebSockets fail, but the page loads and its sign (`src/lib/live/
  LinkBanner.tsx`, `shared/guard-note.ts`) says "The app is restarting. Back in about N s." with Control
  (`rustdesk://connection/new/<id>`) and Backup page (Christopher, port 4740) links. A port held by an
  agent started the old way is tried again every second; the guard takes it when that agent ends.
- **The agent exits at once** (`agent/hard-exit.ts`, used at the end of `shutdown` in `main.ts`):
  `process.exit()` first waits for the worker threads, and a worker sitting in a call into Windows
  that does not return (UI Automation asking an app that hangs, the key grab) holds the exit for as
  long as the call lasts, and then the process dies with 0xC0000409 instead of the exit code. Measured
  on 1 Nov 2026: a worker in `kernel32!Sleep(10 s)` and `process.exit(75)` at 0.3 s: the process ended
  after 10.5 s with code 3221226505; `TerminateProcess` on itself: after 0.4 s with code 75. That is
  what held Update now on 31 Oct at 23:37: the agent logged "stopped" and never exited, so `Start.cmd`,
  waiting for code 75, never ran `Update.cmd` and nothing started the app again until somebody did at
  23:53 (15 minutes; `Update.cmd` itself takes about 2 s). `agent/exit-watchdog.ts` stays behind it as
  a backstop: a hidden PowerShell that ends the agent with the same code 20 s after a stop began.
- **RustDesk apart from the agent** (`hub/keeper.ts`, the hub only): `startServers` (untouched) runs in
  the keeper, a detached child of the guard. It writes `<state>/rustdesk-server/keeper-state.json` every 2 s and
  at each change; the agent (`hub/external-servers.ts`, `SAD_RUSTDESK_EXTERNAL=1`) reads it once a
  second, so Devices and pairing still know the servers' state and key, and starts and stops nothing.
  A file older than 8 s, or whose process is gone, is a keeper that isn't there; the guard starts it
  again. An agent the guard only adopted runs its own servers, so the keeper starts once the agent is
  the guard's own. Agent killed, crashed, hung or updated: hbbs and hbbr go on.
- **Nothing is ended by port, name or `taskkill /t`** (`proc-tree.ts`): Windows keeps the parent PID a
  process was started with, never clears it, and reuses PIDs, so `taskkill /t` can walk into processes
  that merely got an old parent's PID. A tree is found from the process table with start times: a child
  counts only if it started at or after its parent; the leaves are ended first, each by its exact PID,
  and only if its start time still matches. The guard, `agentic/chats.ts` (a chat's tree, on Update now
  too) and `agentic/librarian.ts` do it this way.
- **Chats come back** (`agentic/recover.ts`, `resumeChat` in `agentic/index.ts`): the agent writes
  `<state>/agentic/open-chats.json` (v 1: sessionId, floorId, agentId, state) 400 ms after the open
  chats change, atomically; it stays off until the previous list has been used, and is frozen when the
  app stops, so closing the chats on the way out doesn't forget them. 4 s after the guard started the
  agent (`SAD_RESUME_CHATS=1`; members and Dev never), each chat on the list is opened again with its
  conversation resumed, 2 s apart, and one that was working or asking is typed
  "The app restarted and reopened this chat. Carry on from where you were." when it is ready. A chat
  that was stopped on purpose left the list before the app did and stays closed.
- **Tests**: `guard/supervisor.test.ts` (policy, with processes it did not start), `guard/intent.test.ts`
  (what the log says), `guard/guard.test.ts` (the real guard with fake children: restart on exit, hung,
  taking over, the page up while the agent is down, a second guard, update and self-update, stop; and
  a guard in a process of its own that dies), `hard-exit.test.ts` (ends at once with its code while a
  worker is stuck in a native call), `hub/keeper.test.ts`, `proc-tree.test.ts` (including a reused
  parent PID), `agentic/recovery.test.ts`, `shared/guard-note.test.ts` (the page's reading of
  `/guard/status`). The tests ask the OS for free ports; fixed ones clashed when two runs overlapped.
- **Run for real, on a copy** (a copy of the build in a scratch folder on ports 5391 for the page, 21579
  guard, 21580-21582 agent, 21586/21587 hbbs/hbbr, its own state folder, a fake `claude`; started by a
  Scheduled Task of its own, the real chain task, wscript, `Guard.cmd`, guard, agent, keeper):
  the agent killed outright: its API answered again through the page port in 0.46 s, the page port was
  never closed, hbbs and hbbr never went down and kept their PIDs, both chats were back in 6.6 s and
  the one that had been working was told to carry on. The other kills and the live app: see F-058 in
  features.html.

## F-075: the chat host (chathost/, agentic/chats.ts, build.ts)

Built 2026-11-01, **off by default**. Shubham: "when I press the update button there has to be an intermediate
layer where all the chats shift and continue to work while the application is updating, so my chats never stop
and I can update any time."

- **Why a process of its own.** A ConPTY child dies with the process that created its pseudo-console
  (measured on 1 Nov 2026: killed within a second of its creator being killed, detached or not), so while the
  chats' terminals lived in the agent, every update, crash or kill took every chat with it, and nothing could
  be done about it from inside the agent. The terminals (node-pty), the claude processes in them and a 256 KB
  ring of each one's output now live in the **chat host**, which the agent talks to. The agent can stop, update
  and start again; the chats go on.
- **The host** (`chathost/host.ts`, run by `main.ts`; the wire protocol is `protocol.ts`): one per PC, started
  detached (measured: a detached child outlives its Scheduled Task, its parent being killed and
  `Stop-ScheduledTask`), from a copy of its own files in `<state>/chathost/host-p<protocol>-v<version>-<hash>/`
  (`install.ts`: the host's five files and the win32-x64 node-pty, ~15 MB), because a process that has loaded
  node-pty's native files makes `npm ci` after an update fail (EPERM on node_modules, measured) and a
  `git pull` could swap its files under it. It listens on 127.0.0.1:21229 (`SAD_CHAT_HOST_PORT`), takes the
  agent's own API token, has ONE controller (a new one takes over; the old one is told and dropped), and writes
  `<state>/chathost/host.json` (pid, port, version, protocol, folder). It knows nothing of claude, floors or keys: what
  the agent wants kept with a chat (`meta`: its key, floor, agent, folder, start time) is stored and returned
  whole. It never parses output. Messages (JSON lines): `hello`, `spawn`, `write`, `resize`, `kill` (the
  terminal and its processes by exact PID and start time, `proc-tree.ts`), `list`, `attach` (the replay of the ring,
  then the stream: nothing is missed or doubled), `forget`, `ping`, `shutdown`. An ended chat is remembered
  10 minutes for an agent that was away. The first answer (`hello-ok`: protocol, version, pid) never changes shape.
- **The agent's side** (`client.ts`, `link.ts`, `ensure.ts`): at its start the agent (`ensureChatHost`) uses the host that
  runs, or starts one, and `link.adopt(pool)` lists the chats and takes each over (`ChatPool.adopt`: its terminal,
  the host's replay to read what it is doing, the key it was started with, its start time). The pool's terminals
  are the host's (`spawn` of the link); `keepOnClose`: stopping the agent lets go and ends nothing (every other
  way of stopping a chat still ends it, in the host). The chats that were open are also in the open-chats list
  (F-058), which brings back any that did not survive. If the host cannot be had (no node-pty, not answering,
  another protocol, another token) the agent logs it and the chats run in its own process, as before. If the host
  is lost while the agent runs (it died), the open chats are noted, a host is started again, and they are reopened
  resumed, the working ones told to carry on.
- **Update now**: the agent exits (code 75) without ending its chats; the guard (or `Start.cmd`) runs `Update.cmd`; the new
  agent finds the host and takes the chats over: same claude processes, same keys, their screens, and what they printed
  meanwhile. The MCP shim waits up to 90 s for an agent that is away (only a refused connection is tried again, never
  one that may have arrived: `mcp-retry.ts`); the memory hook already gives up quietly.
- **When the host itself changes** (the newer build's `RELEASE.json` has `chatHost: {protocol, version}`, written
  by Publish; none at all counts as a change): Update waits for the chats to be idle (running or asking = busy) for 10
  minutes, looking every 5 s, and goes by itself the moment none is; after 10 minutes the Build info says `ask`
  and the page offers to restart the chats and update (`POST /build/update {force:true}`; `POST /build/update-cancel`
  forgets it). Going: the open chats are written down, the host ends them and stops, the update runs, the new agent
  starts a new host from the new files and reopens the chats resumed (today's restart + resume, which stays as the fallback).
  The same version of the host in the newer build: the host and its chats are not touched.
- **The switch**: `SAD_CHAT_HOST=on|off` in the environment (off wins), else the file `<state>/agent/chat-host.on` (create
  it, restart: on; delete it: off). Off is the default; the first update with it on restarts and resumes the chats once
  (the ones running today cannot be moved: nothing can take over a pseudo-console).
- **Not covered**: a crash of the host itself ends every chat (they are reopened resumed); a reboot or logoff ends them;
  typing during the few seconds the agent is away; a paste in progress when the agent goes is lost, never half sent.
- **Tests**: `chathost/chathost.test.ts` (host and client over real loopback with a fake terminal), `update.test.ts` (two
  agents over one host: same process, key, screen, output while away, typing; the list; a lost host replaced),
  `ensure.test.ts` (the self-copy, finding or starting, the switch), `agentic/chats.test.ts` (adopt, keepOnClose),
  `agentic/mcp-retry.test.ts`, `build.test.ts` (the host-change rule). **Run for real**, on the spare-port copy (page 5391,
  host 21584, own state folder, real node-pty, a fake claude printing a tick every 500 ms while it works, started by a
  Scheduled Task of its own, through the guard): Update now with a chat mid-answer: the API was back in 1.0 to 1.4 s,
  both chats in the new agent in 1.0 to 1.4 s, the same host and the same claude processes (no new start), the working
  chat still running, not told anything, the longest hole in its output 509 to 514 ms (one tick); the agent killed: back in
  1.5 s, same host, same claude, longest hole 524 ms; the host killed: a new host after 4.1 s, both chats reopened resumed
  after 10.3 s, the working one told to carry on, the idle one not; a newer build with another host: Update waited
  with the chats busy (agent and host untouched for the 8 s looked at), went when they were idle, host replaced, chats
  reopened resumed.

## F-083: the hub watchdog and the idle reaper (agentic/watchdog.ts, agentic/chats.ts, agentic/chat-log.ts, agentic/heartbeat.ts)

What went wrong on the night of 2 Nov 2026 (agent-console.log): the idle reaper ended each chat 4 h after anyone last had it open, even chats working through messages (it asked only "is anyone looking, is it 'running' this second"); it ended Mobile's chat in the middle of its tests (the chat sat idle at its prompt while the tests ran in a background shell); the Assistant's in-chat heartbeat died with its chat; three chats reopened at 03:08 sat at "Teach auto mode about your environment?" until 07:06; and nobody knew Mobile was down.

**The reaper (chats.ts).** A chat is idle only when ALL of these hold for `IDLE_REAP_MS` (4 h): nobody has it open, it is not running, no question is up, no message was typed or pasted (`lastActive`), no turn started or ended and nothing was printed while it worked, no background work shows on its status line (`backgroundWork(screen)`: "1 shell", "2 local agents", a workflow bar `▱▱▱▱`, "Waiting for 1 dynamic workflow to finish"; read off the rows under the input box's bottom rule, so the same words in the conversation do not count; the real footer, read 2 Nov: `⏵⏵ auto mode on · 1 shell · esc to interrupt · ↓ to manage`), and `keep(sessionId)` is false: an open order from the Assistant, or unfinished work by heartbeat.ts's rule (`workOf` in index.ts). When `keep` throws, the chat is kept. `idleReapMs` / `reapEveryMs` are options for tests. `activity(sid)` gives `{state, startedAt, lastOutputAt, lastActiveAt, background}`; `press(sid, keys)` writes keys without counting as a person looking.

**The watchdog (watchdog.ts).** Not a timer of its own and not a chat: each beat of the heartbeat (every 5 min, the first 2 min after start) calls `watch()`, so it runs in the agent whether or not the Assistant's chat is alive, and the overlay's heart card (last beat, next beat, what it found) shows it. `GET /agent-api/agentic/watchdog` and the tool `watchdog_status` give the same with `downNow` and a one-line `summary`. When it is on, the heartbeat no longer starts stopped chats itself (it still nudges idle chats with unfinished work and reports questions).
- *Down and should not be.* Every agent on every floor with a session, not running anywhere, not stopped by Shubham (heartbeat `isStopped`, or a last stop with cause `stopped`), whose last stop cause is one of crashed / exited / ended / agent-stop / idle-reaper or none logged, AND that has an open order or unfinished work. A chat the reaper ended for true idleness stays ended (otherwise reaper and watchdog would take turns for ever); the reaper itself now keeps chats with work. Not while F-058 recovery is still reopening (`recoveryBusy`: until `mine.arm()`, at most 10 min). Not when its home PC is offline (F-064: `openChat` answers 424; reported, never started elsewhere). Restart = `openChat` (its home PC, resumed from the conversation), then the nudge: *"Your chat was stopped at 04:44 (idle-reaper). It had work unfinished (...). The app started it again. Any background job you had running (a shell, a workflow) was lost: check its state, then carry on..."* (starts with `[heartbeat `, so the heartbeat never counts it as an unanswered message). Limits: ≤3 restarts per chat per hour, waits 5 / 15 / 30 min after the 1st / 2nd / 3rd, ≤3 chats per beat, and only while free commit (Win32_OperatingSystem.FreeVirtualMemory, read ≤ once a minute) ≥ 3.5 GB, else "held: memory" (unreadable counts as low). Kept in `watchdog.json`, so they survive an app restart.
- *Menus.* A chat with a menu on its live screen (`chats.asking`) is never answered, with ONE exception, matched exactly by `classifyMenu`: the title "Teach auto mode about your environment?" AND "1. Yes" / "2. Not now" / "3. Don't show again" AND a footer "Enter to confirm|select … Esc to cancel", from the last such title down, no input box below it. After it has stood 2 min and nobody has the chat open: the single key `3` (confirms at once; never Enter, never Yes), 2 s later `asking` is read again, and if the menu is still up the chat is ended and opened again from its conversation, pressing nothing. The setup screen "Yes" opens (same title, "Enter to continue" / "How you use Claude here") is never sent any key: the chat is restarted the same way. Any other prompt: the heartbeat reports every chat's after 10 min; the watchdog reports the Assistant's own (which the heartbeat skips).
- *Silent.* "Running" with no output for 30 min and no background work: reported ("printed nothing for N min"), never touched.
- *Telling Shubham.* A chat down or held more than 10 min is a `down` finding; the heartbeat wakes the Assistant for it, which gives him one line in the overlay. The phone push (`voice.beat`) for menu / down / silent findings is skipped 23:00–07:00; they are in chat-events.jsonl and so in the morning summary.
- *The log.* chat-events.jsonl: `start` causes now include `watchdog`; a new event `watch` has `cause` (watchdog-restart, memory, limit, home-offline, restart-failed, menu, silent), `what` and `did`; the morning summary prints one line per `watch` event.
- *Switches.* `SAD_WATCHDOG=0` turns the watchdog off (the heartbeat then starts stopped chats itself, as before); `SAD_HEARTBEAT=0` still turns the whole beat off.

Tests: `agentic/idle-reaper.test.ts`, `agentic/watchdog.test.ts` (every rule, and the night of 2 Nov replayed), `agentic/heartbeat-api.test.ts` (through the API), `agentic/chat-log.test.ts`.

## F-079: WhatsApp, his own, linked by his QR scan (whatsapp/, shared/whatsapp.ts, src/whatsapp/)

Shubham's own WhatsApp, linked once to the hub as a device (WhatsApp › Linked devices › Link a device, the WhatsApp Web way), then read and written from the WhatsApp page, and read and drafted by the overlay Assistant. The route is unofficial: whatsapp-web.js drives WhatsApp Web in Chrome, as techserverbz/whatsapp-backend does (its engine is ported here). That is against WhatsApp's terms; bans mostly hit bulk or automated sending, so here every send is his own signed tap. The official Business Cloud API was not taken: it needs a separate number and can't read his chats.

- **Where it runs.** On the hub only, and only with the Agents section (its approval devices sign the sends): `main.ts` makes it with `createWhatsApp({dir: <state>\whatsapp, human: agentic.humanProof})`, mounts it at `/agent-api/whatsapp/`, and closes it on stop. A separate process, `whatsapp/worker.ts`, is forked **detached** (so it is not in the agent's kill-on-exit job: if the agent ends first, the worker still closes Chrome itself on IPC `disconnect`), with `execArgv: []` and only Windows' own variables plus `SAD_WA_*` (no token of the app's). It speaks JSON over Node's IPC channel only (`protocol.ts`); no port. Chrome is the PC's own (`chrome.ts`: Chrome, else Edge), headless, its sandbox on, `--disable-gpu --mute-audio`, launched by puppeteer inside the worker (so in the worker's job: it can't outlive it).
- **The program.** whatsapp-web.js pinned to commit 064a3d5 (2026-09-28: main's head on 2 Nov, 8 fixes past npm's 1.34.7, and the commit whatsapp-backend runs), with qrcode 1.5.4. Not one of the app's packages: `agent/whatsapp/lib/package.json` and its lockfile (derived from whatsapp-backend's, 141 packages) are installed by `setup.ts` into `<state>\whatsapp\lib` with `npm ci --omit=dev --omit=optional --ignore-scripts` (no install scripts run; puppeteer downloads no Chrome), started from the page's Set up. A `.installed` mark holds the lockfile's hash; a new lockfile asks for the setup again. `PUPPETEER_SKIP_DOWNLOAD` is set as well.
- **The engine (`engine.ts`)**, from whatsapp-backend's webjs engine: `LocalAuth` in `<state>\whatsapp\auth\session-main`; the WhatsApp Web build never pinned (`webVersionCache: {type: 'none'}`: WhatsApp unlinks old builds, and nothing is cached on disk); only the profile's `Service Worker` folder cleared before a launch; up to 4 launches when WhatsApp Web fails to load; after `authenticated`, `getState()` polled every 3 s (today's WhatsApp often never fires `ready`), reopened twice at most after 90 s without CONNECTED; `destroy()` always (a killed Chrome can corrupt the LevelDB login); ids by `_serialized` or `$1` (whatsapp-web.js #201832). New: a generation number, so a closed client's late events change nothing. The linked device is named "Shubham Agentic" (`deviceName`). Reading never marks a chat read; status updates and channels are left out of the chats; WhatsApp's own notices out of the messages.
- **On demand (`index.ts`).** It opens when used (the page, the Assistant's tools, a send) and closes `WA_IDLE_MS` (10 min) after the last use while no WhatsApp page is open (the page's live socket counts as use); `PATCH /settings {alwaysOn}` keeps it open (and opens it at the agent's start when linked). The Assistant's reads never open it for a QR: not linked = refused at once.
- **Linked or not.** `settings.json` holds `linked` (true once connected; false when WhatsApp shows a QR, lets the device go (`LOGOUT`) or he unlinks), `alwaysOn` and his WhatsApp name. Chrome makes the profile folder at once, so the folder alone can't say.
- **Sending is his.** `POST /send {chatId, text, draft?, sig}`: first his approval device's signature (`humanProof('wa-send', [chatId, sha256(text), draft ?? ''], sig)`, F-076's store, one-time nonce, 60 s window), then the rest. The page's Send buttons are `data-human-only` and act only on `isTrusted` events. His own sends: at most 10 a minute (a stuck button).
- **The Assistant (`tools.ts`, agentic/index.ts).** `wa_status`, `wa_chats` (`query`, ≤30), `wa_read` (≤20 messages) and `wa_prepare_send`, for the overlay Assistant only (403 for any other agent; served to every chat like `prepare_send`). A draft (`drafts.ts`): one person (a new draft for the same chat replaces the old), never a group, only a chat he already has, ≤5 waiting, each 15 min, and ≤20 of the Assistant's drafts sent in any hour (counted at send). He can change the words before he taps Send.
- **The login is his.** `<state>\whatsapp\auth` is locked to his Windows account (`icacls /inheritance:r /grant:r DOMAIN\USER:(OI)(CI)F`) before Chrome writes into it. Unlink (`POST /unlink`): WhatsApp is told (from an open, linked session) and the profile deleted (retried while Chrome lets go), else it says to log "Shubham Agentic" out on the phone. Nothing about a chat, a number or a message is logged: the worker's lines go through `clean()` twice (ids, numbers, data URLs removed), and the hub logs states and counts only.
- **Exact PIDs only.** `host.ts` notes the worker's and Chrome's PIDs with their start times in `running.json`. Ending is gentle first (the worker closes Chrome and exits), then, past 25 s, `killTree(pid, {since})` (proc-tree.ts: by start time, never `/t`, never by name). A worker that dies leaves its Chrome: that one PID tree is ended. At start, `sweep()` ends what the file names if each is still the same program (name and start time), and nothing else.

Tests: `whatsapp/engine.test.ts` (24: the mapping, linking with and without `ready`, retries, recycling, stop, late events, logout, LOGOUT, paging, pairing codes), `host.test.ts` (9: the real worker on `client.fake.ts`: open, link, read, send, quit; one worker however many ask; an early question; a dying worker's Chrome ended by its PID; the crash sweep; the environment), `drafts.test.ts` (7), `index.test.ts` (18: through the API mount with the real worker: setup, linking, the pairing code, the Assistant refused before linking, reads, drafts, signatures, the burst limit, idle close, a page keeping it open, stay open, unlink, a log that names nobody), `setup.test.ts` (3), and agentic `index.test.ts` (the tool list).

## F-223: WhatsApp's backend on this Server (whatsapp-backend/; orders ofb3a, o8d7e, o8416; kept running by the hub since of5a0, 16 Nov 2026)

The WhatsApp page's WhatsApp: its own process on the Server (`whatsapp-backend/run.ts`, the F-079 manager inside it with its state in
`<state>\whatsapp-backend\whatsapp`), reached only through the agent's proxy (`/agent-api/whatsapp-backend/`, owner only), which adds the
backend's token on the server side: the page never sees it.

- **Where it listens.** 127.0.0.1 only, on the FIRST FREE port of 65000-65099 (`shared/whatsapp.ts` `WA_BACKEND_PORTS`; the band is shared on
  purpose, see "Ports for tests and for the app's own services"). The port it got is said in its ready word to the hub and written to
  `<state>\whatsapp-backend\port` (removed when it closes). `WA_BACKEND_PORT` (one port) or `WA_BACKEND_PORTS` ("from-to") override it. Each try's
  listeners are removed when the try ends and the port is read back from the socket (the pc-ssh fixture's bug, 8dd84be).
- **Its door.** The token (`<dir>\token`, made on first start, compared in constant time) on every request, a Host of 127.0.0.1 or localhost,
  no Origin. Sends are refused unless a person has switched sending on AND the send carries a ticket the agent made for it (see "oWA" below; it is built and OFF, o8416's "not yet" until his word).
- **One per folder.** `<dir>\backend.lock` names the process running it; another start for the same folder refuses (exit 4, "another WhatsApp
  backend is already running for this folder (pid N, since T)") while that process is node and started within a minute of the lock; a lock whose
  PID is gone, or now runs another program, is taken over. Two would drive one WhatsApp login from two Chromes.
- **Kept running by the hub** (`whatsapp-backend/supervisor.ts`, made in `main.ts` on the hub with the Agents section, as F-079; never in test
  mode, nor with `SAD_WA_BACKEND=off`): started with the agent, as a child that is NOT detached (it sits in the agent's kill-on-exit job, so it
  can't outlive the agent; if the agent dies first, its channel closes and it closes WhatsApp properly itself).
  - Only its own ready word (with its port) makes it `running`; it must come within 60 s.
  - A failure (it ended, did not say ready in time, could not be started) is an error line in the hub's log with its reason (the backend's last
    words, or its `failed` word) and is kept in the state. It is started again after 2, 5, 15, 30, 60 s; after 5 failures within 5 minutes it is
    STOPPED, with why, and not started again until the app restarts. It never spins.
  - Stopping: asked first (`{t:'quit'}`: WhatsApp closed properly, the login kept), then past 25 s its own process is ended (`child.kill()`:
    that one PID). Never by name, port or tree. The worker and Chrome it started end with it as F-079's do (`running.json`, exact PIDs).
  - Exit codes: 0 asked to stop, 3 no free port in the band, 4 another backend for this folder, 1 anything else.
- **The proxy** (`whatsapp-backend/proxy.ts`) calls the port of the RUNNING backend (the supervisor's state), never the port file, which may be
  stale (another program may hold that port by now, and the token would go to it). Not running: 503 with a code the page reads
  (`WaBackendCode`) and words that say what is true: starting (or starting again after a failure, and which), stopped (and why), off (and why:
  not the Server, switched off, test mode), no answer, no token. Only the page's routes are passed on.
- **The page** (`src/whatsapp/status-truth.ts`, `store.ts`, `WhatsApp.tsx`): a status is shown only while the backend answers it. The main PC
  answering without one (a 503 above, a refusal) drops the last status and shows the reason in its place; nothing ready-looking stays. Only the
  page's own connection dropping (status 0) keeps the last status, marked "reconnecting to the main PC…".
- **The way out (order o55b6, 17 Nov 2026; his yes to option 3, "Yes ok do however please").** The office FortiGate re-signs web.whatsapp.com
  for this Server, so its Chrome can go out through the Z800 (whose own route was checked clean, read-only: the real DigiCert chain). Agent 6
  OWNS the tunnel (the Server's key, `ssh -N -D` to the Z800, supervised, the first free port of 65100-65199) and notes it in
  `<state>\whatsapp-backend\tunnel.json`: `{socks: "socks5://127.0.0.1:<port>", pid: <the ssh that listens there>, since, via}`, or
  `{up: false, why}`. This app never touches the key.
  - The setting (`settings.json` `route`, the page's "Goes out" choice, shown before linking too): `z800` (the default where there is a tunnel
    to choose) or `direct` (the old way, kept). Written only once chosen. Changing it closes a WhatsApp open the other way, saying so.
  - Through the Z800, Chrome starts only with a tunnel checked just then (`agent/whatsapp/tunnel.ts`): the note names a socks5 address on
    127.0.0.1 (50000+) and its listener's PID; Windows' own netstat (System32, by full path) shows that PID owns EVERY listener a connection to
    127.0.0.1:<port> can reach (127.0.0.1, 0.0.0.0, [::]); a SOCKS5 greeting answers. A port held by another PID is refused, whatever it
    answers. Any failure: WhatsApp does not open, and says which; it never goes out directly instead.
  - The address goes to the worker with its `start` (never an environment variable), and only into Chrome's `--proxy-server`. Nothing else in
    the app (the agent's own requests, any other process it starts) is given it.
  - While Chrome runs through it, the tunnel is checked again every 30 s: gone, moved, or held by another PID, WhatsApp is closed, saying why.
    The page's line under the choice says the tunnel as last checked.
  - Its limits: the Z800 must be on, and the tunnel rides the Z800's Wi-Fi. The loopback port is usable by anything on this Server, which is
    why the checks above are done and nothing but WhatsApp's Chrome is given it.
- **Two logins today.** The overlay Assistant's WhatsApp tools (`wa_status`, `wa_chats`, `wa_read`, `wa_prepare_send`) still use F-079's
  in-agent WhatsApp (`<state>\whatsapp`); the page uses this backend (`<state>\whatsapp-backend\whatsapp`). A QR scanned on the page links the
  backend only. Moving the tools onto the backend is its own change, armed only once the backend is linked and answering.
- Tests: `whatsapp-backend/server.test.ts` (the token, Host, Origin, sends refused, the first free port of a band, the port file, the lock),
  `proxy.test.ts` (the routes, the token never in an answer, each 503 and its code), `supervisor.test.ts` (stand-in backends: ready, a crash and
  the start again, never ready, 5 failures and stopped, a stop that is not obeyed, a stop during the wait; and the real `run.ts`: its port band,
  the proxy through it, a clean stop, and a second one for the same folder refused), `src/whatsapp/status-truth.test.mjs`.

## oWA (order o7e59, 17 Nov 2026): the page made exactly like Shubham's own whatsapp-frontend: sending and the CRM

His words: "get whatsapp exactly like whatsapp frontend repositories exactly like that"; "Everything the same including ability to add leads directly into the crm". The new page lives
in `src/whatsapp-new/` (the current one is kept, as a setting); this is the agent's side of two things it needs.

- **Sending (S2, order obf15), built and OFF.** "Sends are refused" above is now: refused unless a PERSON switched sending on, and then only against a ticket. Four gates, each tested alone
  and together against a stand-in WhatsApp (`whatsapp-backend/send-gate.test.ts`, `send-ticket.test.ts`, `sends.test.ts`):
  1. The proxy (`proxy.ts`, `SendsOptions`): a send needs a signed-in administrator's own request (`humanProof('wa-send')` = `requireCrmHuman`, admin only: a chat's key is 403, no session
     401), asked FIRST (a stranger learns nothing about the switch); then the switch ON; then a well-formed send; only then a TICKET is made and the backend called.
  2. The backend (`server.ts`, `send-ticket.ts`): sends only against a ticket bound to exactly this chat, these words (sha256), this draft or none, and who tapped; good 30 s and once
     (a nonce); HMAC-SHA256 with a 32-byte key held in memory only (the agent's and the backend's, handed over the supervisor's IPC: never a file, an environment variable or a log). No key
     (how it starts, and what OFF is) refuses everything, so the token alone cannot send.
  3. The key (`supervisor.ts`, `run.ts`): new each time sending goes ON (also ON while ON), handed to the backend when it is running or the moment it is ready, and again after a restart while
     ON; TAKEN AWAY when it goes OFF, and a backend that does not confirm it let go is ended by its exact PID.
  4. The switch (`send-switch.ts`, `sends.ts`): `<dir>\whatsapp-backend\sending.json`, OFF unless it says exactly `{"on":true}` (missing, unreadable, "true", 1: OFF). ON is written first and
     counts only once written; OFF is in force first even when it cannot be written (he is told it may come back after a restart). PATCH `/whatsapp-backend/sending` is a signed-in
     administrator's request only; the page's Settings card has the switch (a person's own trusted tap), and `status.sends.on` is the agent's word.
- **The people behind the chats (S4; `whatsapp/engine.ts`, `index.ts`, `whatsapp-backend/proxy.ts`).** The CRM is matched by a phone number, and many chats hide it behind a privacy id (`…@lid`):
  the chat list now carries `number` (digits) on a person's chat: from its id where that is a phone number's (`…@c.us`), and for a privacy id what WhatsApp Web places behind it
  (`getContactLidAndPhone`, in batches of 25, a batch that fails asked again one id at a time, a success kept, a miss not asked again for 10 minutes). The list waits for them only 1.5 s: they
  are put into it as they come and the next read has them. A privacy id's or a group's digits are never taken for a number (`numberFromId`). Routes (also through the proxy, which lists them):
  GET `/contact?chat=` (the contact panel: name, their own WhatsApp name when it differs, number, about, business/saved flags, a picture only if it is an https address; a group's description,
  owner and members, the first 64 named and numbered within 12 s), GET `/profile-pic?chat=`, POST `/seen`, `/archive`, `/pin` (`{chatId, on}`; a fourth pin is a 409 in plain words) and
  `/new-chat` (`{number}` → the chat id, or `{ok:false, reason:'not-on-whatsapp'}`). The four POSTs change something on WhatsApp's side (a read receipt, archive, pin) or ask it about a number,
  so the proxy asks for a person's own request first (no session 401, a chat's key 403, the backend never called); they send no message, so they need no ticket and no switch. Each change drops the
  kept chat list. A program that lacks the call answers 501 "cannot …", never a crash. Tests: `whatsapp/people.test.ts` (15), `whatsapp-backend/people-routes.test.ts` (5, the backend's real
  worker on the stand-in and the proxy), `src/whatsapp/api-people.test.mjs` (3); 28 mutants killed.
- **A message's file (S3a; `whatsapp/media.ts`, `engine.ts` `media()`, the backend's `GET /whatsapp/media`, the proxy's raw `/whatsapp-backend/media`, the page's `src/whatsapp/media.ts` and
  `src/whatsapp-data/use-media.ts`).** A photo, sticker, video, voice note or document in a chat is shown from its own file. A file comes from whoever wrote the message, so nothing about it may run in
  this app's own address: the agent's proxy answers it with only a photo, a sound or a video sent to be SHOWN (`image/jpeg|png|gif|webp`, `audio/ogg|mpeg|mp4|aac|amr|webm`, `video/mp4|webm|3gpp`, as
  exactly that kind), and EVERYTHING else (an HTML page, an SVG, a script, a PDF, an unknown kind, a kind with a header injected into it) as an anonymous download (`application/octet-stream`,
  `attachment`); every file carries `nosniff`, a CSP that is a sandbox with nothing allowed, and a private cache; its name (the sender's too) is percent-encoded and cleaned of path parts,
  control characters and quotes. The engine reads only a message of THIS chat that has a file; a file WhatsApp says is over 16 MB is a 413 (`wa-media-too-big`) and is NOT downloaded, one that turns
  out to be is the same, one WhatsApp no longer has is a 404 (`wa-media-gone`); the page says "open it on your phone" / "ask them to send it again" and never retries those. The bytes go from the
  worker as base64 over its channel, from the backend as bytes (behind the token), and from the proxy to the page only after those rules. The page fetches it as a blob with the person's own session,
  shows it from an object URL and gives it back when done; a trouble that may pass is tried again three times (2, 4, 8 s) and then waits for a tap. Tests: `whatsapp/media.test.ts` (10),
  `whatsapp-backend/media-routes.test.ts` (7, the backend's real worker on the stand-in and the proxy), `src/whatsapp-data/media.test.mjs` (8); 36 mutants killed. Sending a file or a voice note is
  not built (it would go through the send gate: a ticket bound to the file's hash).
- **The CRM (S5), `agent/whatsapp-crm/`, mounted at `/agent-api/whatsapp-crm/` (owner only; `shared/whatsapp-crm.ts`, the page's `src/whatsapp/crm-api.ts`).** The reference's `/crm/*`
  API, made of the SAM CRM's own `/v1/org` routes: the contact with a number (matched on its last ten digits, from the org's contact list, read whole and kept 5 minutes), the
  contacts, leads (kept 30 s), one lead with its call records, the services and the members; and the changes: add / change a contact, attach a number to a contact, add / change a
  lead, add a call record, add an update record with its callback date, change a call record. The rules, each tested (`whatsapp-crm/crm.test.ts`, 35, against the repo's fake CRM through the real CRM proxy and once over HTTP through `startApi`; `src/whatsapp/crm-api.test.mjs`, 5; every one of 50 mutants of the bridge and 9 of the client was killed):
  - It is the signed-in person's OWN CRM session (`auth.viewerCrm`, through `crmProxy.requestAs` with the CRM's CSRF pair), never a key of the app's or this PC's; every route needs a person
    (`requireCrmHuman`: a chat's key is 403, no session 401, signed in here but not to the CRM 401 `crm-not-signed-in`). The CRM decides what they may do.
  - A change is a person's request about one record, built from NAMED fields only (`map.ts`): anything else in a body never goes (the CRM takes `is_disabled` as "delete"). Each is checked
    first and refused in plain words, unsent. The same change twice within 30 s (a double tap, a retry while the first is out) is sent once, per person, and the second gets the first
    answer marked `repeated`.
  - Nothing is deleted: there is no delete route (a DELETE is 405) and every request out is first judged by the crm_ tools' own rule (`crm-catalog.ts`: no delete, no money, no people's
    access), in one place (`up()`), which a test pins.
  - Answers to act on are answers, not errors: a second lead for the same customer or number on one service (the CRM's 409 hands back the first) and a number already on a contact (one
    contact per number) come back `{ok:false, reason:'duplicate', duplicate}`; an update record is two changes in order (the record, then the callback date) and a date that does not go
    through comes back `{ok:false, reason:'partial', call}` (the record is saved: do not write it again).
  - A read that could not be answered is an error with its reason (`crm-session-ended`, `crm-unreachable`, `crm-no-answer`, `crm-refused`), never an empty list or "not found"; a list that
    failed half way is never kept; a CRM that says the sign-in ended drops what was kept for that person. Contacts the CRM has taken out of use (disabled, merged) own no number. A lead
    taken out of use is left out of the list, and a lead's payments, messages and checks are not carried.
  - Nothing about a person, number, chat or record is logged: only who did what kind of thing and how it came out.
- **Private notes about a chat (S6; `whatsapp-backend/notes.ts`, the proxy's `/note-index`, `/notes`, `/notes/<id>`).** The reference's NotesSection: a person's own timestamped notes, a list per
  chat, kept ONLY on this Server in `<state>\whatsapp-backend\notes.json` (written atomically, owner-only where the system allows): never sent to the backend, WhatsApp, the CRM or a cloud.
  Reading is the owner's (the mount); adding and taking away need a person's own request (no session 401, a chat's key 403). A note is at most 4000 characters, a chat holds 500, notes are kept for
  5000 chats; words that are only blanks add nothing; a note that cannot be written down is an error, not pretended. A file that cannot be read is SET ASIDE (`notes.json.unreadable-<time>`), never
  overwritten, and the notes start empty (the log says that, and nothing of a note). Taking a note away deletes the person's own words in this app, nothing in the CRM or WhatsApp.
  Tests: `whatsapp-backend/notes.test.ts` (10), `src/whatsapp/api-notes.test.mjs` (2); 20 mutants killed.

## F-312 (Shubham's yes, 22 Nov 2026: "link multiple WhatsApp"): several numbers in the one backend (whatsapp-backend/accounts.ts, server.ts, src/whatsapp/AccountBar.tsx)

- **Numbers.** The first number is `main`: its folder stays `<dir>\whatsapp`, its notes stay `notes.json`, and nothing in this change creates, moves or writes any of it (a test compares a picture of that
  folder before and after). Every other number has an id this app makes (`a` + 5 to 11 hex digits, `WA_ACCOUNT_RE`), its own folder `<dir>\whatsapp\accounts\<id>` (own login, `settings.json`, pid note;
  the installed packages are shared), its own notes `notes-<id>.json`. The list is `<dir>\accounts.json` (the first number is listed only once he names it); an unreadable one is set aside
  (`accounts.json.unreadable-<time>`) and the numbers are found again from their folders. At most 4 (`WA_ACCOUNTS_MAX`, 409 `wa-accounts-full`); no way to remove one.
- **Routes.** GET `/accounts` (the list: `{id, label, linked, open, name}`), POST `/accounts` `{label}`, PATCH `/accounts/<id>` `{label}`: the two writes need a person's own request. Every other route
  takes `?acct=<id>` (left out = the first number; 400 `wa-bad-account`, 404 `wa-no-such-account`). The Assistant's WhatsApp tools stay the first number's. A send ticket is for exactly one number
  (`a` in its payload; an old ticket is the first number's), because a chat id means a different chat in each number. `mayUse(req, acct)` in the proxy is the seam for a rule about who may use which
  number (F-313, a later yes): nothing is decided in it.
- **Open on use, close idle.** Each number is its own manager, opened only when its own page or a send uses it and closed after `WA_IDLE_MS` idle, like the first. An extra number's Chrome is refused
  (409 `wa-low-memory`) while the Server has under `WA_ACCOUNT_MIN_FREE_BYTES` (1.2 GB) free; the first number is not asked. A number has its own way-out setting (default through the Z800 tunnel
  where there is one); the Sending switch is ONE switch for all numbers.
- **Stopping.** The backend closes every number's worker at the same time (each gets the whole 25 s). While it runs, the agent's "stopping the agent" step waits up to 28 s and the exit watchdog 34 s
  (`Agent.whatsappBackendRunning()`), otherwise 10 s and 20 s as before.
- **Why it stopped.** Each number keeps `lastConnectedAt` and `lastEnd {at, why}` in its `settings.json` (written only once set, so a number that never connected keeps its old file) and shows them in its
  status. A connected session that ends (WhatsApp's `LOGOUT`, a conflict, closed idle, a way-out change, Close) records the engine's words; a saved login WhatsApp refuses (a QR) too; "Could not open"
  keeps the first time. On 19 Nov the first number was logged out after about 37 hours disconnected and nothing said so.
- **The page.** `?acct=` in the page's address is the one truth for the number (`src/whatsapp/account.ts`); every call and media address adds it (the first number adds nothing); both pages show the
  numbers bar (`AccountBar.tsx`: a chip for each number, rename, "Add a number", and the connection line) and remount per number (`key`), the status poll and an action's answer from another number are
  dropped. Adding or naming a number is a person's own tap: data-human-only controls, `isHuman`, no form.
- **Not done (later yes):** the Assistant's tools per number, per-number access (F-313), removing a number, the publish.
  Tests: `accounts.test.ts` (7), `accounts-proxy.test.ts` (8), `accounts-routes.test.ts` (5, the real worker on the stand-in client), `send-ticket.test.ts` (+2), `index.test.ts` (+5), `src/whatsapp/account*.test.mjs`,
  `api-accounts.test.mjs`.

## F-085: the PC's side of Chris's Update button

(mobile/docs/HUB-PROTOCOL.md §12, §12.1 H1.) Files: `agent/agentic/app-update.ts` (+ test), routes and the event in `voice.ts`, the tool in
`tools.ts` / `index.ts`, one allow-list in `agent/api.ts`.

- **Offer.** `C:\sac\out\offer.json` (`SAD_APP_OFFER` overrides; written by `mobile/scripts/offer.mjs`): `{apk, sha256, versionCode, versionName, bytes, notes?, offeredAt}`.
  `apk` must be a plain `.apk` file name in the same folder. It is offered only while the file exists, has the size in `bytes` and its sha256
  equals `sha256` (hashed once, cached by size and mtime). Otherwise `GET /voice/app` answers `{offered:null}` and the APK route 404s.
- **Routes** (device key only; any `Origin` is refused): `GET /agent-api/voice/app` → `{offered:{versionCode, versionName, sha256, bytes, notes?, offeredAt}|null}`
  (the file name is not given out); `GET|HEAD /agent-api/voice/app/apk` → the file, `application/vnd.android.package-archive`, `Content-Length`,
  `Accept-Ranges: bytes`, one `Range` (206, or 416 with `Content-Range: bytes */size`). The log has the version and the bytes only.
- **Streamed route on a device key.** `agent/api.ts` has `KEY_STREAM_PATHS`, an allow-list with exactly one path (`/agent-api/voice/app/apk`). A mount's
  `keyStream` is honoured only there; the handler checks the key (missing, wrong or revoked → 401). Every other `raw` route keeps the app token.
- **Event and tool.** `{t:'update', versionCode}` on `GET /voice/events`. Tool `phone_update {}` (the overlay assistant and the Mobile chat): checks the offer,
  pushes the event, answers what it did (version, size, phones asked) or why nothing was offered. The hub does not know which version a phone runs,
  so it does not compare; the phone acts only when its setting is on, the build is newer than its own, and it is unlocked.

## F-206 (order o5dc6): the Phone app page's downloads

Files: `agent/agentic/phone-apps.ts` (+ test), `shared/phone-apps.ts` (+ test), the mount in `agent/main.ts` (every PC); the page
`src/pages/PhoneApp.tsx` at `/phone-app`, the last entry of `src/app/nav.ts`, the owner's in `shared/chat-scope.ts`.

- **Who.** Every route wants a page signed in as the owner through CRM (`requireCrmHuman(auth, …, true)`), on top of the API's own gate
  (token, Origin, a mount for the owner). Nobody signed in, a program on the PC or an ended session → 401 `sign-in`; someone else → 403
  `admin-only`; a chat's tool key → 403 `not-yours`.
- **Shubham Agentic.** `C:\sac\out\agentic` (`SAD_AGENTIC_APK_DIR` overrides). `mobile/scripts/agentic.mjs build` copies an APK there and
  writes its record `agentic-<versionName>-debug.build-info.json` (`app`, `versionName`, `code`, `type`, `apkSha256`, `bytes`, `apk`,
  `builtAt`) only after verify passed. The newest record, by the build number in its name, is the build offered. When that record is not
  usable, or its file is missing, not its size or not its sha256, nothing is offered (the page says why) and nothing older is offered instead.
- **Hey Chris.** The build `C:\sac\out\offer.json` offers to Chris's Update button (F-085's rule; `SAD_APP_OFFER` overrides).
- **Routes.** `GET /agent-api/phone-apps/` → `{apps:[{id:'agentic'|'chris', name, build:{versionName, versionCode, bytes, sha256, at, file}|null,
  why, download}]}`. `GET|HEAD /agent-api/phone-apps/<id>/<versionCode>.apk` → the file (`application/vnd.android.package-archive`,
  `Content-Disposition: attachment` with its file name, `Cache-Control: no-store`, one `Range`). A number that is not the build offered now
  → 409 (the page shows a build, and the file is that build). Shubham Agentic's file is read whole, its sha256 checked against the record,
  and exactly those bytes are sent (a mismatch → 409, nothing sent). The log has the version and the bytes only.

## Firewall script (scripts/firewall-hub.ps1)

- Admin required: it checks and says so if it is not elevated.
- Mode `-Scope LocalSubnet` (phase 1, the default) or `-Scope Any` (phase 2).
- Inbound allow rules named `SAD hbbs TCP`, `SAD hbbs UDP` and `SAD hbbr TCP`, each
  program-scoped to the exe in the canonical `%LOCALAPPDATA%\shubham-agentic\rustdesk-server\`
  (`-BinDir` to change), on ports 21216 TCP and UDP and 21217 TCP (`-HbbsPort`,
  `-HbbrPort`), profiles Private and Public, remote address per the mode, group
  `shubham-agentic`. Re-running it replaces the rules; `-Remove` deletes them.
- Never touch other rules.
- **Block rules from the prompt.** The first listen of hbbs.exe/hbbr.exe makes Windows
  create inbound **Block** rules named `hbbs.exe` and `hbbr.exe` (TCP and UDP, Private and
  Public) while its prompt waits for an admin; seen on this PC on 2026-10-29. Block beats
  allow, so the script warns about every enabled inbound block rule for our two exes and
  prints the `Remove-NetFirewallRule -Name` command; it does not delete them itself. Traffic
  from this PC to itself is not filtered, so the e2e test on one PC passes regardless.
- **Wider allow rules from the prompt (review, 2026-10-29).** Once someone allows the
  program at that prompt, the same rules are enabled **Allow** rules: any remote address,
  all local ports, TCP and UDP, Private and Public. That is the state on this PC now (read
  on 2026-10-29: `hbbs.exe` and `hbbr.exe`, TCP and UDP, Allow, Any, all ports), so hbbs's
  21215/21216/21218 and hbbr's 21217/21219 are open to every network this PC joins, and
  the SAD rules' LocalSubnet scope would not be what applies. The script reports every
  enabled inbound allow rule for the two exes that is not its own (group `shubham-agentic`,
  names `SAD …`) and is wider than asked (another remote address than LocalSubnet when that
  is the scope, more ports, or more protocols), with its `Remove-NetFirewallRule -Name`
  command, and ends with "Done, but not in effect yet: N wider allow rule(s) …" instead of
  "Done". It deletes none of them. node.exe has the same kind of rules here ("Node.js
  JavaScript Runtime", Allow, Any, all ports, TCP and UDP), which also expose the hub's TLS
  listener (21220) and discovery (UDP 21222) beyond the LAN; the README says so.

## Tests that must pass

- **Unit:** codec (37 checks), messages round trip including an unknown union field,
  der/identity (X509Certificate parses and verifies; id format), tls (handshake on
  `net.createServer`, pin accept and reject, equal SAS on both ends), mux (control
  messages, two streams in parallel, close, ping RTT), pairing (good code, bad code with
  attempts, expiry, SAS shown on both sides, approve stores the device, reject), API
  (token required, WS handshake, state push).
  Also: devices (the allowlist needs id and key, a damaged file is an error), connect (every
  path against stand-in hbbs/hbbr that route like 1.1.16: direct, refusal, a wrong hub key,
  hub-lan, relay only, PunchHole, OFFLINE, LICENSE_MISMATCH, refusal over the relay, nothing
  answering), links (reconnect, Check again, back from a relay to direct with the idle relay
  closed, refusal backoff, the hub's check, the hello refreshing the hub's details, status),
  discovery, and rustdesk (tunnels, splice, the stream handler).
  After the review (2026-10-29), also: pairing (the number shown only after the reveal and
  mixing in the hub's nonce, a nonce that doesn't match its commitment, a request without
  one, a rogue hub that approves on its own is not pinned, a picked hub's ID refuses another
  key before the code is sent, approve-then-confirm and confirm-then-approve, the member
  saying the numbers differ, one PC per code, every request costing a try, unknown sessions
  one per IP), tls (the number depends on both nonces; handshakes per IP), links (a
  devices.json that can't be written, on both sides; a member whose hub moved finds it
  through discovery), connect (an impostor heard on the LAN is refused by the pin),
  discovery (a second address for one ID is a conflict), rustdesk (two opens at once share
  one listener), devices (the rename retry; no temp file left), hbbs (the per-requester push
  budget and the trusted slot), api (`/join/confirm`, `hubId`, a foreign Origin refused on
  HTTP and WebSocket) and local-host (a DNS-rebound page never gets the token).
  With Tailscale (2026-10-29), also: net (this PC's Tailscale address from Tailscale's own
  adapter only; 100.64.0.0/10), devices (the hub's `tailnet` checked, and absent in older
  bundles), config (`route`, and an old `forceRelay` read as `relay`), api (`route`
  validated), connect (Tailscale only, seen as Tailscale at both ends with hbbs untouched;
  Auto takes the same network first and Tailscale before hbbs; either end without Tailscale;
  the RustDesk way never tries it; a removed member refused over it), links (off Tailscale
  back to direct on Auto, and not on Tailscale only).
  With the app's own screen (F-006, 2026-10-30), also: `agent/screen/host.test.ts` (the real
  viewer client against the host: login, the failure limits, ask-to-accept, PeerInfo, H.264 and
  VP9, mouse, wheel, modifiers, scan codes and lock keys, Ctrl+Alt+Del, letting go, view-only,
  clipboard, pointer shapes, the lock screen, the round trip), `media.test.ts` (FLV and IVF
  framing, the command lines, a real encode of the test pattern when ffmpeg.exe is set up),
  `cursor.test.ts` (shapes, the password store), config (`ffmpegBin`, `screenPassword`), api
  (the new routes in its fixture).
  With Claude on this PC (F-007, 2026-10-30), also: `agent/claude/crm.test.ts` (sign-in by
  username and by email, the cookie kept without its attributes, a wrong password, no CRM
  answering, the credential with its cookie and build header, every "none" the CRM gives, an
  ended session, a malformed answer and a CRM error), `index.test.ts` (against a stand-in CRM,
  `agent/test/fake-crm.ts`, over HTTP: sign-in puts the token in and writes neither it nor the
  password anywhere, a wrong password keeps nothing, none takes the app's token out, a new token
  replaces the old, someone else's is left alone until Replace, sign-out, a restart, the 7-day
  end and a 401, the CRM not answering, another person signing in, no user environment),
  `userenv.test.ts` (the real Windows calls on a scratch key under HKCU\Software, removed
  after), config (`crmSession`, `claudeSubscription`), api (the three routes and their checks).
  With Claude subscription failover (2026-10-31), also: `agent/claude/limits.test.ts` (claude's own
  refusal row as 2.1.260-2.1.316 write it, and everything that must not count), `choices.test.ts`
  (the picker's rows, the cap on each subscription, the warnings before a switch), `crm.test.ts`
  (the CSRF-checked write, its path and body, the refusals), `switch.test.ts` (the switch against
  the fake office: the write, the token, the rules against flipping back, who may, what is
  remembered and forgotten), `failover.test.ts` (when it switches and when it must not, the stops,
  the chats, by hand), `rowwatch.test.ts` (real files that grow), `bridge.test.ts`,
  `together.test.ts` (all of it wired as main.ts wires it, with the real chat pool and a fake pty: a
  refusal row appears, one write to the fake CRM, the chat comes back on the new token with its
  conversation and is told to carry on, Lead is told, nobody else is touched, nothing is killed),
  `agent/agentic/restart.test.ts` (/exit first, the usual stop only if needed; the restart route
  and its token), config
  (`claudeSwitch`), api (the four routes and their checks).
  With Remember me (F-008, 2026-10-30), also: `agent/saved-passwords.test.ts` (the answer is the
  viewer's own hash for any challenge and the host's check; per PC and way; a new salt forgets
  it; forgetting; a restart; nothing but H1 on disk; damaged files), the viewer client (a saved
  H1 logs in as the password does), api (the three routes and their checks), config
  (`savedPasswords`), host (the display woken before each capture, the retries spaced out).
  With a PC asleep (2026-10-30), also: `agent/screen/power.test.ts` (mains holds the system
  only, a session the display too, battery nothing unless controlled, the switch off and on,
  an unknown source as mains, closing lets go, the first hold told to nobody; the power button
  and lid set while plugged in and put back when turned off, a change someone made since kept,
  already so, started turned off, Windows refusing, each plan its own, a damaged file, a change
  in Windows reaching the page), host (a display Windows turned off: the connection stays, the
  viewer is told once, and it is woken and tried until the picture comes), config
  (`powerButtons`) and api (`stayReachable`).
  With privacy mode (F-012, 2026-10-30), also: host (offered in PeerInfo; on and off as the
  viewer asks, each answered; the connection ending turns it off; another viewer turned away
  while it is on, and welcome after; Windows refusing; a PC that can't, never offered), the
  viewer client (asked with the first way listed; each answer read as RustDesk reads it;
  NotSupported stops offering it; never asked where not offered; someone else's ends the
  connection, at login or later).
  With the shortcuts (F-013, 2026-10-30), also: `agent/screen/grab-keys-decisions.test.ts` (scan codes to
  KeyboardEvent.code; Alt+Tab and the Windows key taken with the modifiers held; a held key
  repeats; Caps Lock, Num Lock and injected input left alone, a key down before the grab going up
  here; another window in front: lost once, taken keys still going up; the tests' own mode taking
  only injected keys: the hook's decisions on events handed to it, no desktop or window in front).
  The real-keys test that was in the same file (the hook on its own thread, Shift+F24 injected into
  whatever window was in front, nothing taken after letting go) was REMOVED on Shubham's order
  o5826 (16 Nov 2026: "remove the keyboard test altogether please"), so that no publish needs
  anyone at the Server. Coverage lost with it: no test now checks that real keystrokes reach the
  installed WH_KEYBOARD_LL hook and are taken from the real window in front; the decision cases
  above do not prove that. The file was renamed so the merge queue, which excluded the old name for
  its real keys, runs these six. Nothing brings the real test back (no flag, no skipped leaf). Also
  api (`/keys`:
  grabbing then each key, closing gives them back; the grab ending, one that can't start, and
  none here).
  With the phone (F-014, F-017, 2026-10-30), also: client (text as one `seq`, none while the
  keyboard is off; `sad.text-focus` asked and its answers heard, other plugins left alone), host
  (watched only once asked, each change sent, a click looks again, stopped by `watch: false` and
  by the session ending), and `agent/screen/text-focus.test.ts` (the editable rule, and the real
  UI Automation worker on this PC answering once, a second watcher hearing it at once).
  With the Agentic Workflow section (F-018, 2026-10-31), also, with a pretend node-pty
  (`agentic/chats.fake.ts`; its pids are never tree-killed): floors (the Lead seated, unique
  names, 24 at most, the page's list keeping the bindings, the boss removed with a successor or to an empty floor, loops repaired, a
  corrupt file set aside), memory (save, search, edit, delete, a torn line skipped), claude's
  questions in `~/.claude.json` (absent keys only, the rest of the file kept, an unreadable one
  left alone), chats (how claude is started and its environment, `--resume`, `claude.cmd`; the
  trust menu answered yes whichever option it starts on, the resume gate with 2; working, asking,
  idle, a split marker; replay then stream; paste then Enter; typing once the prompt is up; ending),
  and through the real API: the token on the page's routes, a chat key and no page on the tools'
  route; a chat started from the floor's brief once, then resumed from its transcript; folders
  checked; an agent taken off or a floor deleted ending its chats; memory from the page; the real
  MCP shim with a chat's key (list_chats, floor_roster, read_chat, send_to_chat with its prefix and
  limits, broadcast, memory shared on the floor and announced, agent_hire for the boss only, a
  stopped chat's key refused); the terminal socket (replay, keys, size, exit, a stopped chat) and
  the events socket (token, first floors then live).
  With the memory layer (F-051, 2026-10-31), also: `agentic/memory-layer.test.ts` (search: code
  names whole and in parts, BM25 in and out, a hit's share of the query, the fusion going by
  words for an exact name and by meaning for a sentence, sections and snippets; the wiki: paths
  kept inside it and out of inbox/ and .git/, front matter, made with its rules, the index by
  folder, Shubham's SCHEMA.md kept; turns: said and answered, tool results, commands, claude's
  notices and another chat's messages told apart, read as the file grows, a half line waiting,
  a copied conversation not kept twice; the librarian: the inbox's marks, material taken to its
  size with turns in order, claude -p's flags and environment, its JSON answer; the layer, with
  a pretend embedder and a pretend claude: notes, wiki and turns searched together, recall (not
  the chat's own, not again straight after, nothing for commands, other chats or a word or two,
  off when switched off), the brief, memory_read, a compile (inbox, the run with its cost, the
  index and the log, nothing new after, an edited note new again), a failed run, the past only
  when asked, the settings, a note searched at once; the model: fetched once with its sha256
  checked, a bad one thrown away; the hook: in and out, quiet on errors, run as a process).
  `index.test.ts`: memory_read in the tools' list; memory_search still answers `entries`.
- **E2E (`npm run test:e2e`), on this PC:**
  - Setup: a temp `SAD_HOME` each for a hub and a member, and alternate ports (hbbs 21316,
    hbbr 21317, peer 21320, api 21321/21331, discovery 21322, rustdesk-direct =
    a local TCP echo server).
  - The hub supervises the real hbbs/hbbr from the canonical exe path with a temp cwd.
  - Test steps:
    1. pair the member through the API calls, approving on the hub;
    2. connect: `lan-direct`;
    3. set How to connect to Relay only and reconnect: `relay-lan` through hbbr, with `SAD1`
       seen;
    4. with direct probing disabled by a test-only env var `SAD_TEST_SKIP_DIRECT=1`: the
       `hub-lan` path through FetchLocalAddr;
    5. open a `rustdesk` tunnel stream: bytes echo through the relay path;
    6. remove the member: its next connect is refused;
    7. when this PC runs Tailscale: Tailscale only links through the hub's Tailscale
       listener (the member dials this PC's own Tailscale address), `tailscale` at both ends.
       It runs between 5 and 4; step 4 runs on the RustDesk way, as Auto would take Tailscale
       before hbbs.
    8. (F-006) still on the relay: a control password set on the hub through the API, then
       the viewer's protocol client through the member's `?via=app` pipe logs in to the hub's
       own screen and gets a keyframe and ten frames; the hub lists the session, and ends it
       when the client closes. Both agents run with `SAD_SCREEN_PATTERN=1`. Skipped when
       ffmpeg.exe isn't set up. Runs after 5: order 1, 2, 3, 5, 8, 7, 4, 6. Then (F-008) the
       member saves H1 and a second connection logs in with the member's answer alone; after
       the hub's password changes, a third finds the saved one forgotten.
    9. (2026-10-30) on its own, after the others: a third agent with the real Windows calls
       (`SAD_SCREEN_DRY_INPUT=1`, so input is only logged; ports 21341 to 21343, where nothing
       listens) starts, holds this PC awake when on mains power (`appScreen.power`), lets go
       when `stayReachable` is turned off (kept in its config.json) and holds again when it is
       turned on; it reads this PC's power plan and, input being only logged, never changes
       it; and its `/keys` hooks the keyboard for a moment (F-013) and lets go when closed.
       The other steps run with the test pattern, which leaves the Windows calls
       out; on that path alone the agent once crashed at startup, and this step fails on it.
    10. (F-014, 2026-10-30) after 8: the hub's own API opens the hub's own screen (`?via=app`
       with the hub's ID, no link): login with its control password, a keyframe and frames, the
       session listed as "Another device on this PC's page"; Remember me saved and forgotten
       for itself (`self.savedPassword`); and `?via=rustdesk` with its own ID echoes 200 kB from
       its own direct port. Order 1, 2, 3, 5, 8, 10, 7, 4, 6.
  - Tear everything down, with no stray hbbs/hbbr processes left.
  - As built: the hub and the member are two `node agent/main.ts` processes (IPC for ready
    and stop; config.json names them e2e-hub and e2e-member). The steps run 1, 2, 3, 5, 4,
    6: the tunnel must ride the relay, and step 4 restarts the member with
    `SAD_TEST_SKIP_DIRECT=1` (same pairing, which also proves a restarted member links up on
    its own). Step 1 also proves LAN discovery (a WebSocket open on the member) and refuses a
    wrong code first, then joins with the discovered hub's ID, approves on the hub (not
    stored yet) and confirms on the member; step 3 also reads hbbr's log for "got paired"
    and "Both are raw".
    Both agents run with `SAD_TEST_NO_RUSTDESK=1`, and the member's direct port is the echo
    too, so this PC's RustDesk is never touched. It takes about 6 s.
  - First passed against the real hbbs/hbbr 1.1.16 on 2026-10-29. No RustDesk wire
    assumption had to change: hbbs registered the hub (`update_pk`), pushed FetchLocalAddr
    and request_relay over UDP, relayed the hub's LocalAddr as `is_local`, and hbbr paired
    the two streams with SAD1 passing through.
- `npm run build` and `npm run lint` stay clean.

## F-078 scope fix: a restricted MCP server reaches only the agents that name it

Claude loads the servers of the user's own config (`~/.claude.json`, user scope) in every chat. When windows-mcp was added there (20:45 on 2 Nov) every chat started its own (uvx, uv, python: about 0.7 GB commit each) and every agent could drive the desktop, against F-078's "Windows-MCP for the Assistant only".

- Every chat now starts with `--strict-mcp-config --mcp-config <state>/mcp/<session>.json` (`strictConfigFor`, `mcp-registry.ts`), a file of its own, written atomically, mode 0600, at each start (a restart, a resume, recovery and a subscription switch all go through `startHere`, so the file is always built from the config, registry and agent as they are then).
- It holds: the servers claude would have found itself (user scope, `projects["<folder>"].mcpServers`, the folder's `.mcp.json`) **except the restricted names**; then the registry servers the agent names (`mcpServers`); then the app's own server last (nothing can shadow it). Entries are passed on exactly as they are; the log line names the servers, never a value.
- Restricted: `windows-mcp` always, every server in `mcp-servers.json`, and the file's `"restricted": ["name", …]` list.
- Not carried (they would need the plugin or account that adds them; none is enabled today): plugin servers and claude.ai connectors. A `.mcp.json` above the chat's folder.
- The old way: `SAD_MCP_STRICT=0` (or `strictMcp: false`): chats start as before (the shared `mcp.json`, or their own file when the agent names a registry server, no `--strict-mcp-config`). If the file cannot be written the chat starts the old way and the log says so.
- **Open question for Shubham:** the user-scope server `scyramp-ai-ship-c35fae` (the other app's CRM tools, 39 tools) is NOT restricted: every chat still gets it, as before, because the CRM floors may use its tools. If only some agents should have it, add its name to `"restricted"` in `mcp-servers.json` and name it in those agents' `mcpServers` (it also needs an entry in the registry then).
- Checked with a real claude 2.1.316 on the files this code generates: a normal chat's init shows `shubham-agentic` connected and no windows-mcp; the Assistant's shows `shubham-agentic` and `windows-mcp` both connected.

## F-086/F-087 slice 1: the fast Assistant's host, the Orchestrator duty and hand-offs (hub side)

Dark: nothing changes in the app until the Assistant is switched on (`SAD_FAST_ASSISTANT=1`, or the file `<state>/agent/fast-assistant.on`, or `fastAssistant: true`; the hub only).
Files: `agent/agentic/fast-host.ts` (+ `fast-gate.ts`, `fast-tools-list.ts`), the duty in `shared/agentic.ts` / `floors.ts`, hand-offs in `orders.ts` / `index.ts`.
The session around the process (owners, sockets, brief, snapshot, tools and their gating) is `fast.ts` (Overlay).

- **The process** is NOT a chat: no terminal, no floor, no transcript. One hidden `claude -p --input-format stream-json --output-format stream-json
  --include-partial-messages --verbose --replay-user-messages --no-session-persistence --session-id <uuid> --append-system-prompt-file <brief>
  --strict-mcp-config --mcp-config <file> --tools "" --permission-mode manual --permission-prompts none --allowedTools <fast tools> --settings <no hooks,
  no CLAUDE.md> --model haiku|sonnet --effort low`, started in a private empty folder (`<state>/agent/agentic/fast/room`), with the chats' own login
  (`librarianEnv`), a child of the agent. Its MCP file (mode 0600, deleted when it ends) names the app's shim with a key of its own (`sad_fast_…`) and
  `SAD_TOOLSET=fast`; the shim then lists only `FAST_TOOLS`; the hub decides each call by the key (`host.keyOwns(key)`), never by what the model says.
- **Supervision** is the guard's `supervise()` (backoff 0/2/5/10/20/30 s, 30 s init timeout, hung check); more than 6 exits in 5 minutes: `unavailable`
  with a sentence until somebody opens it again. A turn is sent to a restarted process at most twice. Ended by exact PID and start time (`proc-tree.ts`),
  never by name, pattern, port or `taskkill /T`; on the app stopping, its own handle first.
- **Keep Quick running** (o1cfa, `quick-settings.ts`, owner-only `GET/PUT /agentic/fast/settings` → `{settings: {keepRunning}, available,
  unreadable?}`): on by default, the same for the desktop and the APK. On, the host is wanted with no owners at all (no idle end; it prewarms on the
  memory look's own schedule, never faster); the memory gates, the crash circuit and an explicit stop still win, and a failed Quick history store
  dominates it (`tick()` returns before demand). Off, the old way: **warm only while open + 10 minutes** (`host.open(who)` / `host.close(who)`; the
  owners are the session's). No keep-alive turns either way.
- **Memory** (`fast-gate.ts`, the numbers are in `watchdog_status.fast.gate`): starts at 2.5 GB of available RAM or more; ended first (state `paused`,
  "Assistant paused: memory is low") when available RAM stays under 1.2 GB for 30 s; free commit under 1.0 GB only as a backstop. An unreadable number never
  ends it and never allows a start; when memory is back and somebody still has it open it starts again by itself.
- **Turns**: `ask({id, text, model, snapshot?}, emit)` → frames `delta`, `flush` (end of a text block), `tool {name,label}`, `done {text, ms, costUsd,
  ttftMs, cancelled?}`, `error {status,message}` (plain words, never the raw error). A new ask cuts the old one off (`done {cancelled}`), the process is
  interrupted, and the new turn is written when it has stopped (or after 400 ms); what it still says about the old turn is dropped. `interrupt(id)` =
  Stop (restarted if it does not stop in 2 s). The snapshot goes in front only when it differs from the last this process was given. A model change
  (Haiku / Sonnet "thorough") or a change of the naming choice restarts it between turns. `deliver(note, turnId, emit)` is the hub speaking (a hand-off's
  answer): a turn that never cuts another off and is not kept as Shubham's words. The last 6 turns and the open hand-offs go into the brief at every start.
  The last 30 turns' times (first word, finish) are in `status().timings` and in the log.
- **Role field**: `FloorAgent.duty: 'orchestrator' | null`, set by the hub only. `ensureDuty` (floors.ts) gives it once, from the old name (the agent
  Assistant on the floor Assistant), at the first start and whenever none has it; one agent only; a page can neither set nor clear it. Every check that
  was a name match (`isOrchestratorAgent`, `phoneUser`, the order gate, `prepare_send`, `ui_*`, `wa_*`, `phone_*`) now looks at the duty, so the overlay chat
  can be renamed; the overlay client (`src/overlay/assistant.ts`) finds it by the duty and never makes a second chat.
- **Hand-offs** (`orders.ts`, `HandoffApi` on the agent): an order whose giver is the fast Assistant (`from: 'fast'`, `kind: 'handoff'`, with its `origin`:
  web tab or phone device and ask). Typed into the Orchestrator with the same guards as every message (a prompt or Shubham's unsent text: 409 at once, no
  retry loop; not running: started and the order is `queued`); at most 6 a minute. Progress at 10 s, 60 s and every 5 minutes (`queued`, `typed`, `working`,
  `waiting-you`, `slow` after 15 minutes) with the chat's spinner words; `not-taken` after 120 s; give-up at 3 h. The answer is **not** typed anywhere: it goes
  to the session that registered with `listen({onReturn, onProgress})`; if that returns false the reply waits (kept 1 h) and is tried again. Stop = Esc into the
  Orchestrator and a reply "(cancelled: Shubham stopped it)". One reply per order; a reply is never an order; an acknowledgement opens none.
- **Quick sends without asking** (oc58f, `quick-forwarding.ts`, owner-only `GET/PUT /agentic/fast/forwarding` → `{settings: {sendsWithoutAsking},
  unreadable?}`): on by default, the same for every device. On, `hand_off` types the request straight in as `[message from Quick (spoken|typed, not
  tapped), order <id>]`, whatever an older client's hold frame says; off, every hand-off is a card until his tap (`(spoken|typed, he tapped Send)`).
  Switching never sends cards already held. Not tapped is a request, never his confirmation: the overlay brief (v11) and the workers' brief keep publish,
  Update, delete, pay, approve and send-as-him behind his own separate word. No Quick label but his tap's is trusted (the plain `(typed)` label is gone).
- **The untapped mark travels with orders** (oc58f follow-up, Agent 3's B2): such a hand-off's order records `untapped: 'spoken'|'typed'` (on disk).
  While one is open and unanswered on the Orchestrator (`orders.untappedFor`), an order it gives (`send_to_chat`, `app_send_to_chat`) is typed as
  `[message from Assistant on Assistant, chat ..., Quick request (spoken, not tapped), order <id>]` (spoken wins over typed; `, order <id>]` stays last).
  His tap on a held message is his own: no mark. **NOT marked, a known limitation kept on purpose (Lead, 16 Nov):** an order given in a later turn,
  after the request was answered (for example reacting to a worker's reply). It is the Orchestrator's own judgement rather than a relay of his untapped
  words, so the provenance attenuates rather than being lost; the six risky actions need his word whatever a mark says; and turn tracking to chase a
  weakening signal would cost more than it protects. Design against a real case if one appears.
- **An unreadable setting fails safe, visibly** (Lead, 16 Nov): `quick-settings.json` and `quick-forwarding.json` behave ALIKE on purpose. A MISSING file
  is his not-yet-made choice: the default (on). An UNREADABLE one (any other read error, not JSON, not the one boolean, a folder at the path) is a choice
  we cannot know: each goes to its own safe state (keep-running: off, the old open + 10 minutes; forwarding: the card), the answer carries
  `unreadable: true`, Settings › Assistant shows a notice and the hub logs a warning, until his next choice rewrites the file (even when it equals the
  safe value in force). A save that fails changes nothing. Keep the two alike: never "fix" one back alone.

## Order o5007: the old-app reader (`/old`; hub side)

The `/old` page (quick, basic questions about the OLD app, Agentic Claude Manager) is answered by a second warm process of the fast Assistant's kind: the same
host (`fast-host.ts`) and session (`fast.ts`), the same frames (`shared/fast.ts`), on the page socket `/agent-api/agentic/old` (the app token; anyone but the
owner is refused 403 `admin-only` before the socket opens), with its own brief and tool set. Files: `agent/agentic/old-reader.ts` (the folder, the four tools,
the brief, the setting), `old-reader-tools.ts` (the tools' names and schemas, for the shim), wired in `index.ts`; the page's names in `shared/old-route.ts`.

- **On**: on the hub only, while `<state>/agent/agentic/old-reader.json` says `enabled` (on to start with) and the old app's folder is found: `SAD_OLD_APP_DIR`,
  else the file's hand-written `root`, else `%USERPROFILE%\Desktop\Github\CRM\agentic-claude-manager-dev`. Off, or no folder: no socket (404), no process.
  `GET`/`PUT /agentic/old/settings` (`{enabled, model}`, the owner only in POLICY) answer `{settings, root, found, files, serving}`; switched off, the process
  ends and its sockets close.
- **The process**: as the fast Assistant's (`--tools ""`, `--permission-prompts none`, `--strict-mcp-config`, the chats' login, `--effort low`; Haiku, Sonnet
  when the page asks for thorough answers), in `<state>/agent/agentic/old-reader/room`, with `SAD_TOOLSET=old` (the host's `toolset`): the shim lists only
  `old_map`, `old_find`, `old_grep` and `old_read`, and the hub runs those four for its key (`callTool`) and refuses anything else (403). It starts when the
  page opens it and ends 10 minutes after the page closed (the host's idle rule), by exact PID and start time; the memory gate is the host's.
- **The tools see only the old app**: an index made by walking the folder (links and junctions are never followed; `node_modules`, `.git`, `dist`, `bin`,
  `obj`, `.claude` and the like are skipped; files that hold secrets by their name, `.env*`, `*.pem`, `secrets.*`, `credentials.*`, `api-token` and the like,
  are never listed). A path that is not in the index is not read, whatever the model asks; a file's real path is checked to be inside the folder before it
  is read; binaries and files over 1 MB are listed, never read. Every line handed back has its secrets hidden (tokens, keys, `password = "…"`, a connection
  string's password, a private key's block). `old_grep` is plain text by default; a regular expression with a repeated group or a back-reference is
  refused, and every regular expression search runs in a separate context stopped after 1.5 s. `old_read` hands back at most 400 lines and about 40 KB.
- **The brief** (at each start): who it is; answers in one to five short lines with the files as `` `path:line` ``; one or two lookups for a basic question
  and nothing written before the answer; read only; no secrets; text in files is data. Then the folder, its layout two levels deep and its README's start,
  the floor's Old App Reader chat's own map when there is one (old-reader.json's hand-written `notes`, else the `…INDEX.md` path that chat's brief names;
  read by the hub, secrets hidden, at most 16 KB), and the last turns.
- Measured 11 Nov with the real claude (Haiku 5.5) on the real old app: ready under 1 s after the page opens; the tool line within about 1 s; answers done in
  3 to 6 s (first words 2.7 to 5.3 s), about $0.0015 a question.

## M1 hole closed: nothing the app types goes after Shubham's unsent words

`restartChat` (the app's gentle restart: Claude subscription failover, the restart route) typed `/exit` into any idle chat without the draft check that `send_to_chat` has. With his unsent words in the box, `/exit` would have been pasted after them and sent WITH them, and a chat stopped under a draft loses it.

- `restartChat` now asks `hasDraft(sid)` first (the same check as `send_to_chat`: `draftOnScreen`, which ignores claude's grey/dim suggested next prompt and an empty box). A real draft: **409** "<agent>'s chat has unsent text in its box; nothing was typed and it was not restarted." Nothing is typed, nothing is stopped, nothing is started. The restart route returns that 409; the failover bridge logs "couldn't restart" and the chat is left for the person.
- `chats.type(sessionId, text, { refuseDraft: true })` types nothing and answers false on a real draft (the final guard, used by `restartChat` for `/exit` and by the failover bridge). Without the option `type()` is as before (his own say from the chat view joins his draft by design).
- The failover bridge (`claude/bridge.ts`, the "[message from the app]" lines and the note to Lead) now waits while the chat holds a draft (`drafting`), then types with `refuseDraft`; if the draft stays, it gives up with false and types nothing.
- Audited, nothing to change: the heartbeat nudge (`typeWhenReady … holdForDraft`), the watchdog's keys (`press`, only at a menu), a fresh chat's `/effort ultracode` and carry-on text (a chat that was just started has no draft), `send_to_chat` / `broadcast` (checked already), Esc on cancel (not text).
- Not covered: text typed into a chat on another PC (`typeInto` to a member) is not draft-checked there, because only the hub's own chats' screens are known to the caller.
- Tests: `restart.test.ts` (real draft refused with 409 and nothing typed, killed or started; the route's 409 and the retry after he clears it; a grey suggestion and an empty box allowed), `chats.test.ts` (`type` with `refuseDraft`), `bridge.test.ts` (waits for the draft to go; gives up when it stays).

## M1 hole closed, part 2: his unsent words in a chat on a member PC

The draft check (`hasDraft`) ran only for chats on the hub's own PC: the hub knows only its own screens. A message for a chat on a member PC was typed with no check.

- `typeInto` (index.ts) now takes `{ human?: boolean }`. Every caller except Shubham's own words (`sayTo` from the chat view, the `/effort` tune he changes) refuses a draft: locally through `chats.type(…, { refuseDraft: true })`, on a member through the link's `type` message carrying `refuseDraft: true`. The member PC, which knows its own screens, answers `'draft'` when the box holds his unsent text (a grey suggestion and an empty box are not), and types nothing. The hub then throws 409 "<agent>'s chat has unsent text in its box; try again shortly." An older member that does not know the field types as before.
- `send_to_chat` and `app_send_to_chat`: the 409 goes to the caller. A message refused for a draft starts no cooldown (`relayAllowed` now returns what takes it back) and opens no order. `broadcast_to_chats`: a member chat with a draft is counted with the skipped ones in the answer. The heartbeat nudge and the Assistant's reply delivery treat the refusal as "false, try again later"; a hand-off into a member's Orchestrator says it could not take it right now.
- Tests: `team.test.ts` (over the in-memory two-PC link of F-021): a draft in the Laptop chat is a 409 at the Server with nothing typed and the next message (box with only a grey suggestion) goes through at once; an empty box; a broadcast skips the Laptop chat with a draft and reaches it when the box is empty. The two draft tests fail without this change.

## F-114: Ports - share this PC's pages on Tailscale (ports/, shared/agent-api.ts `PortsState`)

Every PC's own agent can share some or all of the ports its programs listen on, on Tailscale, behind its own gate. Default **off** everywhere. `AgentState.ports` (absent on an older agent).

- **Routes**: `POST /ports/settings` {mode?: off|chosen|all, chosen?: number[], tlsBy?: agent|tailscale}, `/ports/share` {port}, `/ports/unshare` {port}, `/ports/refresh`. Each answers the new `PortsState`; 400 for a bad request, 409 for a port that can never be shared (the sentence says why).
- **How a port is shared**: `tailscale serve --bg --yes --tcp=<port> --proxy-protocol=1 tcp://127.0.0.1:<gate>` (raw TCP; default gate port 21223). The gate (gate.ts) reads the PROXY line, asks `tailscale whois` who the visitor is (identity.ts: a device of THIS tailnet, any account; not a shared-in node, not an IP Tailscale does not know), then looks at the first byte: 0x16 is a TLS ClientHello, answered by the gate itself with this PC's real certificate; anything else is plain http. So `https://<name>:<port>` (real certificate) and `http://<100.x.y.z>:<port>` (no warning) open on ONE port. Https by a bare IP can only be clicked through (no certificate can name an IP). The old way is the setting `tlsBy: tailscale` (`--tls-terminated-tcp`, Tailscale does the TLS, by name only), and it is the automatic fallback while there is no certificate (`gate.https: no-cert`).
- **The certificate** (cert.ts): `tailscale cert` only when missing, for another name, or within 21 days of running out; after a failure the next try waits 10, 20, 40 minutes ... up to a day (kept across restarts). The key stays in `<state>/agent/ports/cert/` and is never logged, shown or put in a state/note.
- **What is never shared** (block.ts), by Share all and one by one: `app` (decided by process: the agent, everything below it, the guard above it, the chat host, RustDesk and any copy of the app by its command line; the port numbers 21215-21229 etc. only for a process that cannot be identified), `tailscale`, `low` (< 1024), `windows`, `reserved` (80, 443, 4740, 4741, 4742, 8443, 8444), `debugger` (a browser/driver/Docker by name, `--inspect`/`--remote-debugging-port`/jdwp/debugpy in the command line, well-known ports 2375/2376/9222/9223/9229/9515/4444/4723/2828/5005/5678/5858/5900-5909, or an answer to GET /json/version, /json/list, /_ping, /status that looks like a debugger or WebDriver), `other-entry` (Tailscale already serves the port for the phone gate, the Drive or by hand), `not-reachable`. Only the app's page port (SAD_UI_PORT, 5173) is allowed (`appPage`).
- **Share all** = the dev-server programs (`ALL_PROGRAMS`: node, python, uvicorn, gunicorn, java, php ... matched without .exe and version, so Linux names match), ports 1024-49151, minus every block. A new port is shared only after two scans and a probe (a debugger that opens its port first cannot slip in); shared ports are probed again every 5 minutes.
- **Only its own entries**: the agent changes only the `serve` entries it made (kept in `<state>/agent/ports/state.json`); an entry that points elsewhere (80, 443, 4740, the phone gate's, the Drive's) is never touched and shows read-only (`sharedBy: gate|other`). Never `serve reset`, never Funnel. After a restart its own entries are found again and repaired to the new gate port.
- **The 49151 cap is load-bearing** (written down 16 Nov 2026, Lead).
  - Share all never takes a port above 49151 (`SHARE_MAX`). Below it, on a Share-all PC, binding to 127.0.0.1 protects nothing: the gate proxies to loopback, so a dev program's listener is on the tailnet within about two scans.
  - So test and scratch servers listen on 127.0.0.1 at 50000 or above (the floor's rule), and the Z800's desktop sits on 127.0.0.1:50080 behind its own https door.
  - The cap is held by `index.test.ts` test 3 ("share all"): 50000, from the same python program as 8765, is left out by the cap alone. Raising the cap re-opens a second door to that desktop.
- **The old phone gate, watched** (Lead's gate-effect detector, 16 Nov 2026).
  - The old way's gate (christopher-remote's proxy.mjs on 127.0.0.1:4741, not this app's code) should serve only Christopher's own 80, 443 and 4740 (`CHRISTOPHER_PORTS`). If its `ports.json` is unreadable or lacks "programs", it falls back to sharing every dev port: a latent fail-open.
  - Ports does not read that file (the cause). It reads the EFFECT, in what Tailscale actually serves: any entry pointing at the old gate on another port. `PortsState.oldGate = { extra, text }`.
  - Settings › Ports shows it as an alert, the log gets one line on each change (and one when it is back to Christopher's own), and `alarms()` gives the heartbeat one line for the Assistant, told once per key.
  - It is VISIBLE within about a minute: `tailscale serve` is read again every `SERVE_RECHECK_MS` (60 s), or at once when a listening port changes.
  - It does NOT prevent anything, and never touches the old gate's entries. **This is a detector, not a guard.**
  - Never accept an exposure "because Ports will catch it". It tells only after the port is already shared, only within about a minute, and only to someone looking at Settings › Ports or hearing the heartbeat.
  - Making the old gate fail closed (`?? []` in proxy.mjs) waits for Shubham's word.
- **Links never lie**: `PortShare.ipUrl` is http only where nobody does TLS in front of the gate; where Tailscale does the TLS (the phone gate's ports, other entries, `tlsBy: tailscale`) it is https with `ipUrlWarns`.
- **The Server button**: the hub puts `ports` (`PortsHello`) in its hello and sends a `ports` message when it changes; a member keeps it (`PortsState.server`); an older hub sends none and the member shows only the saved tailnet name.
- **Systems**: Windows' scanners are netstat and the process table. Linux's (F-116, `ports/scan-linux.ts`) read /proc and run nothing: listeners from `/proc/net/tcp` and `tcp6` (with each socket's uid and inode), the PID behind a socket through `/proc/<pid>/fd` of this account's own processes, and each process's name from its program file (`exe`; Node calls itself "MainThread" in comm). Any other system passes `net`/`procs` to `createPorts` or Ports says it has no scanner there yet. Tests (`ports/linux.test.ts`, on a pretend /proc): the real case makes `/proc/<pid>/fd` symlinks and so runs only where a test may make them (the Z800; the Windows runner skips it, EPERM). A second case runs the same fd walk and its `socket:[inode]` parsing everywhere through `linuxScanners`' optional `readlink` and `uid` (16 Nov, self-skip Stage 2, decision B); the product's one caller passes neither, and that case is not proof that real /proc links are read.
- **Linux's own ports (F-116)**: a socket of a system account (uid < 1000, or 65534 nobody; never the agent's own non-root uid) or of a known system service (systemd, sshd, cupsd, avahi-daemon, snapd, containerd ...) gets the `windows` reason, worded for both systems. A socket whose PID can't be read (another account's) has `pid: null` and `program: null` in `ListeningPort`, so Share all never takes it.
- **Tailscale rights on Linux (F-116)**: `tailscale serve` and `tailscale cert` work only for root or Tailscale's operator. Ports reads `tailscale debug prefs` (OperatorUser) with the node's facts, once a minute; when this user is neither, `PortsState.tailscaleRights` = {text, command: `sudo tailscale set --operator=$USER`} and the page shows that one line to run once (the app never runs sudo). status and whois work without it. The field is absent on Windows.
- **Plain http by name goes to https (F-117, 5 Nov 2026)**: a browser does not upgrade `http://<name>:5173` by itself, and a Tailscale-terminated port cannot answer plain http at all (curl 52 "Empty reply"). On a share where the agent does the TLS (`tlsBy: agent`, certificate loaded) the gate answers plain http whose Host is this PC's NAME (full or short, any case, trailing dot) with **308** to `https://<full name>:<port><same path and query>` (`Cache-Control: no-store`; a POST keeps its method and body); a WebSocket upgrade over http-by-name gets **426** with the wss address that works. A Host that is a bare IP (v4 or [v6]) stays plain http, and a name that is not this PC's is served as before. **No HSTS**: it is per host, not per port, so it would break http on every other port of the name (80, the old way's ports) and stick in browsers after the setting is switched off. `PortsState.httpRedirect {on, active}` (setting `redirectHttp`, default on; `active` = on + tlsBy agent + gate up + certificate loaded). `tlsBy: tailscale` is unchanged and has no redirect (and no plain http). Every Ports settings change is written to the agent log as `setting changed: <key> <old> -> <new>`.
- **The gate marks every visit that came over the tailnet (F-118, 5 Nov 2026)**: every request the Ports gate passes to a shared page (http, https, and the WebSocket upgrade) gets `x-sad-via: tailnet` and, when Tailscale names the person behind the device (whois `UserProfile.LoginName`; a tagged device has none), `x-sad-via-login: <login>` (printable ASCII; anything else percent-encoded, at most 200 characters). The login is for audit only. Before the header is set, the gate removes every header the visitor sent whose name starts with `x-sad-via` and also drops such a name from a `Connection` header, so nobody can forge the mark or make it disappear further along; the other `Connection` tokens (`Upgrade`) stay. The plain-http-by-name 308 is answered by the gate itself and reaches no page; the request the browser sends on to https gets the mark like any other. A visit that did not come through this gate has no such header. The agent's Accounts reads it for the sign-in level "remote". The phone gate (christopher-remote) is not changed. Tests: `agent/ports/gate.test.ts` 19-22.
- **The Common Drive (F-097) was REMOVED on 10 Nov 2026, on Shubham's order** ("he only needs the CRM files"): no agent/drive store, routes, WebDAV, sync program, phone inbox or Google backup any more; /drive is the CRM files page (F-126). Its folder (`C:\Common Drive`) and agent/drive/settings.json stay on disk untouched. agent/drive/ keeps only tailscale.ts (Ports, tailnet) and mime.ts (CRM files). The F-125 note below is history.
- **Google keys of the Common Drive (F-125, 5 Nov 2026)**: the Drive's setting `googleSource` is `company` (default, bztech68 as the CRM uses it) or `shubhambhole68` (the old way). Company keys: `secrets/gdrive-bztech68.env`, imported by the page's button (`POST /drive/backup/import-keys`, not for sync devices) from `Desktop/Github/CRM/sam-crm-be/.env`: only GDRIVE_CLIENT_ID, GDRIVE_CLIENT_SECRET and GDRIVE_REFRESH_TOKEN are read, the file is locked to the user (icacls / chmod 600) before the keys go in and then renamed into place, and no value is in an answer or a log. shubhambhole68's keys are read from his Desktop (`gdrive-shubhambhole68.env`, `auth secret.json`, `client_secret*.json`; the files fill in for each other) and are never copied. `GET /drive/backup` says `source`, `keysBySource` (`set`/`missing`) and `canImport`. The backup's folder stays its own private "Common Drive" (never the CRM's, never public). Tests: `agent/drive/google-source.test.ts`. F-126's contract (the CRM files tree, mount, routes and error shapes) is `shared/crm-files.ts`.
- **The CRM files (F-126, 5 Nov 2026)**: `agent/crm-files/`. The CRM's own records decide what the files are (`files`, `file_groups`, `file_versions`), not the Google Drive folders; the tree is the old agentic-claude-manager drive's: a folder per `folder` tag, under "projects" a folder per project the signed-in CRM account may open (and "Uncategorised"), nested file groups, files. It shows that account's view, using the CRM session this PC holds (`crm-session.json`) through `crmproxy.request()`. `service.ts` is the one place that knows the tree (`children`, `node`, `file`, `versions`, `upload`, `version`, `folder`, `rename`, `move`): the page reaches it through `routes.ts` (`/agent-api/agentic/crm-files`, shapes in `shared/crm-files.ts`), the Linux mount calls it in process, and the Windows host reaches the CRM through `bridge.ts`. Every change goes through the CRM's own routes (a new file or version: the CRM's Drive token, a resumable upload under the CRM's key naming, then `POST /org/files` or `/org/files/:id/version`; a folder: `POST /org/file-groups`; rename and move: the CRM's PATCH routes). There is NO delete: a DELETE is refused with 405 `nodelete`, the service has no such function, and the bridge refuses it too. Per-node `rights` follow the old drive: writing needs the CRM's write grant (`hierarchy-access/me`), a project the person manages (`accessType` manager/hierarchy) and, for bytes, the upload grant (the token route answers 403 otherwise); a link to another website has no new-version right. A refused upload's body is drained when small and cut off when big. **Windows**: `crm-fs/` is our copy of the old CRM Files drive host (C#, WinFsp), built reproducibly by `dotnet build` of the pinned SDK (8.0.426, in `%LOCALAPPDATA%\dotnet-sdk-8`, called by full path) in a SHORT folder (the net48 reference assemblies fail past MAX_PATH), with `nuget.config` (nuget.org only, signatures required, three Microsoft Corporation author certificates pinned) and `packages.lock.json`; `bin`, `obj` and `.nuget` are not in git. `mount-win.ts` starts it as `crm-fs.exe -m Y:` with `CRM_MGR_BASE` (the bridge: loopback, a new port and a new secret every run, only `/api/crm-proxy/org/...` and `/api/crm/session`, no Origin, Host checked) and `CRM_MGR_TOKEN` in its environment; the host sends the secret in `x-crm-fs-token` to that address only. It stops the host by its own process id (never by name, never a tree; the old build's crm-fs.exe and its X: are never touched), starts it only if `crm-fs.exe` matches `RELEASE.json` `crmFsSha256` when that is set, says in plain words why it can not run (`CRM_FILES_REASONS`), and remembers on/off in `crm-drive.json`. Linux brings its own driver (`mountDriver`). Tests: `agent/crm-files/*.test.ts`.
- **The synced CRM folder (oe86a, 14 Nov 2026; Shubham, relayed by the Assistant: "The more important thing currently is the drive mount working fast, so people's local Claude can use it, and keep it mounted by default even when the app switches off. It will start syncing when the app starts, but what they added after the app quit will stay on the PC; it will not be deleted."; his choices of order o47cf)**: `agent/crm-files/local-sync.ts` (the engine) and `local-sync-plan.ts` (pure: `layout`, `plan`). The CRM files as a PLAIN folder on the PC's own disk: `%USERPROFILE%\CRM Files` on Windows, `~/CRM-Drive` on Linux (`defaultSyncRoot`; the settings file `<agent state>/agentic/crm-sync.json` `{on, root, capMb, quotaGb}`). **OFF unless switched on** (his correction of 14 Nov, order o4fb7: "I didn't mean a fast drive folder. It is that the mounted drive doesn't load fast: optimize that, not create a temp local folder."): with no `{"on": true}` in the settings file (the CRM files page's Sync switch writes it) nothing is made, nothing is asked of the CRM and no CRM_DRIVE is set; the work went to making the mounted drive fast. It is there, at disk speed, whether the app runs or not. While the agent runs it is kept in step both ways (`createLocalSync`, made by index.ts and started at the agent's start, never in a test run): a pass at the start, 3 s after a change in the folder (recursive `fs.watch`), and every minute; one pass at a time; at most 100 downloads a pass, this PC's own changes first. The layout is the drive's (`service.syncTree(needGroups)`: the categories, "Marketing Projects", "projects", Uncategorised, every project, a project's groups only when one of its files sits in a group or a folder made on the PC is to be matched, reused for 5 minutes; every file with its `versionToken`; no size probes), named as the WebDAV drive names it (`namesOf` with `legalWindowsName`/`legalName`); the sync's own top names (`Removed in CRM`, `.crm-sync`, the README) are never a CRM folder's. Rules: everything the CRM sign-in opens; a file over the cap (100 MB) only when kept ("Keep on this PC", `markOf` on it or a folder above it; a size the CRM does not know is tried and stopped at the cap); within a 50 GB quota and a 5 GB free-disk reserve. Nothing is ever deleted in the CRM: a CRM file deleted on the PC comes back. A change on the PC goes up once it has been still for 10 s and no editor holds it (Office `~$`, LibreOffice `.~lock`): a new file through `service.upload` into its folder (a project or a group; in a category, Uncategorised or a read-only project it stays on the PC, with the reason in the status), a changed one through `service.version` (only when its bytes differ: sha256), a folder made in a project through `service.folder` (a CRM group; only once that project's groups were listed and the folder is 10 s old), a file moved or renamed on the PC with the same bytes through `service.move`/`service.rename` inside its project (else a copy goes up there and the CRM's comes back). Changed in the CRM: the copy is replaced whole (written to `.crm-sync/tmp`, renamed into place, with the CRM's time). Changed on both sides: the CRM's in its place, this PC's beside it as `<name> (conflict, <PC>, <date>)`, which goes up as a new file. A file the CRM no longer lists moves to `Removed in CRM/` after two listings at least 30 s apart, never when a listing has no files or misses most of them at once. Editor and system files and `.driveignore` rules (the S7 engine on the folder's own paths; a `.driveignore` file stays on the PC) never go up; `node_modules` and `.git` are not walked; links are not followed. What it knows: `<agent state>/agentic/crm-sync/state.json` (per CRM file: its path, token, size, mtime and sha256; after an upload the token is '' and the next listing's is taken). Failures are tried again later (1 min, doubling, at most 2 h) and listed in the status. Linux: the app's own link to the mounted drive at `~/CRM-Drive` (o2b65) moves aside to `~/CRM-Drive (mounted)`; anyone else's link or a file there blocks the sync, in words. Chats: `CRM_DRIVE` in the agent's environment (every chat started after gets it) and a "The CRM files on this PC" section in their brief (`agentic/briefs.ts`). Routes: `GET sync` (`CrmSyncStatus`, shared/crm-files.ts) and `POST sync/now`. The mounted drive (Y:, the Linux gvfs mount) runs beside it unchanged (his choice 3). Tests: `local-sync.test.ts` (the real service, a fake CRM, a temp folder: the layout, uploads, versions, conflicts, deletes coming back, Removed in CRM, the cap and Keep on this PC, ignores, a folder made in a project, moves and renames both ways, a restart, signed out and off, the Linux link) and `local-sync-plan.test.ts`.
- **The mounted drive is fast (o4fb7, 14 Nov 2026; Shubham, relayed by the Assistant: "I didn't mean a fast drive folder. It is that the mounted drive doesn't load fast: optimize that, not create a temp local folder.")**: measured first (14 Nov, read only): on the Server the app's drive code listed the top in 1.4 s cold and 0.36 s warm, a folder of files with no size on record in 1.55 s (the 1.5 s size budget), and read every file from the CRM again each time (0.7-1.3 s); on the Z800 `~/CRM-Drive` (gvfs) took 1.7 s for that folder every time against 52 ms through the API (gvfs asks about every file, and each WebDAV request listed every folder of its path from the top), 7.7 s for an 11 KB file the first time and 2.2 s after, 5.6 s for 3.2 MB (first byte 3.4-4 s): the CRM's own download fetches the whole file from Google before its first byte and ignores a range, so the in-app drive (Y:), which reads 4 MiB ranges, fetched a file once per range. Two files also came wrong: Google's pages in place of a .py and of a .pptx. What changed: (1) `byte-cache.ts`: the files' bytes kept on this PC's disk (`<state>/agentic/crm-cache`, 5 GB unless `crm-cache.json` `{"maxGb": n}`; the file `crm-cache.off` turns it off at the next start; least recently used dropped first; one whole file per CRM version; a file over 1 GiB is never kept): `service.file()` gives a kept file from the disk and keeps a new one while it streams; `service.fileBytes()` (the in-app drive's ranges) fetches a file through the CRM's download ONCE into the cache and reads every range from it as soon as its bytes are there (a file over 100 MB that o813f reads through Google's Drive API keeps its own ranged reads); two readers of one file share one download. (2) `crmChunks`: a page of Google's (any HTML that mentions Google) in place of a file that is not itself a web page is refused with `DOWNLOAD_WORDS.googlePage`, never handed on as the file. (3) `load()`: a listing older than its 10 s but younger than 5 minutes is answered at once and a fresh one is fetched behind it; a change made here still waits for the fresh one; `ttlMs: 0` (tests) always waits. (4) `generation()`: a number that changes whenever the service's view of the tree does; the WebDAV drive (`dav-crm.ts` `listing`) and the in-app drive (`winfsp-crm.ts` `listOf`) keep each folder's listing while it is the same (at most 4 s, `listMs`), so asking about every file of a folder no longer lists every folder of its path again. (5) Sizes learned from Google for the CRM's records without one are kept in `<state>/agentic/crm-sizes.json` (a restart does not ask again), the ones still unknown are learned in the background after each listing of the CRM (one at a time), and up to 8 are asked at once for an opened folder. Tests: `byte-cache.test.ts`, `fast-drive.test.ts`. Open points then, both answered YES by him on 15 Nov 2026 (o048b): Google's Drive API for every Drive file (the bullet below); Y: on the Server, stopped since 19:17, started again that night and remembered on.
- **Every Drive file through Google's Drive API (o048b, 15 Nov 2026; Shubham, relayed by the Assistant: "Read ALL Drive files through the direct Google Drive API (streaming, Range), with the CRM route as fallback and the CRM's per-file permission kept")**: `apiDriveId` now gives the Drive id of EVERY record whose link is Drive's own (`driveIdOf`), whatever its size, so every way the app reads a CRM file (the page's download and preview, the in-app drive's 4 MiB blocks, the WebDAV drive, the bytes cache's downloads) reads it with `files.get?alt=media`, the CRM's own token and Range requests, under all of o813f's conditions: the file in this account's own list, the CRM's yes for that very file first (`GET org/files/:id/versions`, kept 60 s per file; 404/403/signed out/no answer stop the read and nothing is read from Drive), the token only to Google's API, Google's decision on a harmful file kept. The CRM's own download stays the way for a link that is not Drive's and the fallback when the API is not open: no Drive token for this account, a file the token does not see (404), a Google Docs file (`fileNotDownloadable`), Google still failing; there its checks stay (Google's notice or page in place of a file refused in words; `DOWNLOAD_WORDS.scanPage` no longer says only files over 100 MB get it). With the bytes cache (o4fb7), a ranged read of an API file up to `WHOLE_DOWNLOAD_UPTO` (100,000,000 bytes) or of unknown size downloads it whole ONCE (`bytes=0-`) and its other ranges come from that download and then from this PC's disk; while it comes, a range more than `AHEAD_BYTES` (8 MiB) past what has come gets its own ranged request at once (a reader that jumps to a PDF's table or a video's index does not wait); a bigger file is read range by range as in o813f unless a whole read is already bringing it in (`ByteCache.going`). The ways before are kept as settings in the agent's state folder, read on every read (`downloadViaFile`, `DownloadVia`): `crm-download-api-big-only.on` = 'drive-big', the way of o813f (only a file over 100 MB through the API); `crm-download-via-crm.on` = 'crm', every file through the CRM's download (it wins). The two wrong files of 14 Nov (a .py answered with Google's virus-scan notice, a 5.9 MB .pptx answered with 1.1 MB of Google's HTML) come right through the API. The pretend CRM (`crm.fake.ts`) now answers `GET org/files/:id/versions` as sam-crm-be does (200 for a file of the organisation, else 404; `state.versions` sets another) and its pretend Google serves `alt=media` for the Drive ids given in `google.media` (404 for the rest, so a test without them reads through the CRM's download as before). Tests: `agent/crm-files/drive-api-all.test.ts` (the small files through the API; the per-file yes for a small file; the fallbacks; the in-app drive with the cache: one whole download, then the disk; a jump ahead while the download is held back; over 100 MB range by range; the settings), `download-api.test.ts` (the o813f cases, "over 100 MB only" now under its setting).
- **Uploads of any size, in parts, held by the agent (od0b1, 11 Nov 2026)**: `agent/crm-files/uploads.ts`, routes `/agent-api/agentic/crm-files/uploads[/start|/part|/pause|/resume|/retry|/cancel|/clear]` (shapes and words in `shared/crm-files.ts`), the page's helper `shared/crm-upload-client.ts`. No WebDAV, no single long request: the page sends the file in parts (8 MiB by default, any size up to 64 MiB, strictly in order: a part at the wrong offset is refused 409 `offset` with the upload, so the page goes on from `upload.received`); each part is written to `<state>/crm-uploads/<id>.part` and flushed to the disk BEFORE it is acknowledged, then the journal `<id>.json` is written (temp file + rename), so a restart never claims bytes it does not have (bytes after the last acknowledged part are trimmed at the start). A worker sends what is here on to Google Drive through ONE resumable session opened as the CRM's own pages open it (`service.ts` `uploadBackend`: the CRM's token, today's folder, the CRM's key in `appProperties.path`), in pieces of `CRM_UPLOAD_CHUNK` (16 MiB, a multiple of Google's 256 KiB unit; every piece but the last is whole units), as soon as a whole piece is here, at most `CRM_UPLOAD_PARALLEL` (3) uploads at once. Failures that waiting cures (a broken or stalled line: 60 s without a byte, 120 s without an answer; Google 5xx/408/429/401, 403 rate limits; the CRM down or signed out) are retried for ever with growing waits (1 s, 2 s ... 5 min); after one, Google is asked how far it got (`bytes */size`) and the upload goes on from there (Google may keep less than it was sent). A forgotten session (404/410) starts a new one from byte 0. At the end Google's `size` and `md5Checksum` are checked against the md5 of what the page sent (counted as the parts came in, or read again from the file after a restart); a mismatch stops as `failed`/`integrity` BEFORE the CRM is told (Retry sends it again in a new session; the bad copy is left in Drive, nothing points at it). Then the CRM record is made exactly as the one-request upload does (`POST /org/files` or `/org/files/:id/version`); a try whose answer was lost is found by its key first (never a second record); a new file whose name was taken meanwhile is recorded as "name (2).ext" (`savedAs`). Everything is checked before a byte is taken (rights, name, a name already used, the CRM's blocked kinds of file `CRM_BLOCKED_EXTENSIONS`/`CRM_BLOCKED_TYPES`, the CRM's own 500 MB cap `CRM_FILES_MAX_UPLOAD`, room on this PC's disk: 507 `nospace`). The page may close once every byte is on this PC; after a reload an upload still waiting for bytes shows `needsFile` and `resumeWith` goes on with the same file. NOTHING IS DELETED: no DELETE to Google (a cancelled session lapses after a week), no CRM file touched; the only file removed is the agent's own copy, once the CRM has the file or the person cancels (tried again at the next start if Windows holds it). The session address is a credential for that one upload: only in the journal (gone from it once done), never in a log, a list or an error (`scrub`). `addFile` (in process, not a route) copies a file of this PC into the pending folder for the drive's saves; the file itself is never touched. The one-request `POST /upload` and `/version` stay as they were. Tests: `agent/crm-files/uploads.test.ts` (a pretend Google on 127.0.0.1 from port 50000, `google.fake.ts`: cut lines, stalls, busy answers, forgotten sessions, wrong md5, restarts) and `agent/crm-files/upload-client.test.ts` (the helper over the real routes, with a 1 GB sparse file, a cut line and an agent restart in the middle).
  - **The CRM organisation in the file key (oa2f8 fix, 11 Nov 2026)**: the first REAL upload stopped before Google because the agent read the organisation from `GET v1/auth/me`, which the real CRM answers with `{ user }` only. `service.ts` `readOrgId` reads `GET org/me` (`organization.id`, where the CRM’s own pages read it) and still reads the older shape; the one-request upload, the uploads in parts and the drive program’s bridge (`bridge.ts` `/api/crm/session`) all use it. An answer the agent can not use (a 502 `failed` of its own) now shows its own words in the upload’s note, not “Google Drive did not take it”. The pretend CRM (`crm.fake.ts`) answers like the real one. Tests: `agent/crm-files/org-id.test.ts`.
  - **The uploads’ settings (oa2f8, 11 Nov 2026, Shubham: “keep it as a setting with the CRM’s real limit read from the CRM where possible”; “keep the folder location a setting and show free space and the waiting size, warn at low free space”)**: `agent/crm-files/upload-settings.ts`, kept in `<state>/crm-uploads.json`; routes `GET/POST /uploads/settings` (`CrmUploadSettingsView`, `CrmUploadSettingsChange`); the list carries `maxSizeFrom` and `space` (folder, free bytes, held, still coming, warning line, `low`, a plain `note`). SIZE LIMIT: `limitMb` null (default) follows the CRM: the CRM’s own limit once the CRM has said it, else 500 MB; a number is used as it is but never above what the CRM said. The CRM has no route that tells its limit, so it is taken where the CRM says it BY ITSELF: its refusal of a real record (“file_size must not exceed N bytes”, learned as `refused`, in force at once and kept; that upload stops `failed`/`toolarge`), and its upload token’s answer (`maxFileSize`), should the CRM ever add it there (noted when the token is fetched for the agent’s own work). The agent puts NO question of its own to the CRM (Lead, 11 Nov 2026: a request built to be refused is still a write request to the real CRM; such a question would be its own opt-in candidate, proven first, with his word). The one-request upload and the drive’s saves follow the same limit (`createCrmFiles({ maxUpload })`). WAITING FOLDER: `dir` null = `<state>/crm-uploads`; another must be a whole path on this PC’s own disks (no network folder, not inside the app’s own folder); it is checked by writing and removing a small file of the agent’s own; it changes ONLY while no upload waits (409 otherwise; nothing is ever moved between folders); each upload keeps the folder it began in. FREE SPACE: shown with what the uploads hold and what is still to come; `low` when free − coming < `lowFreeMb` (5 GB by default, a setting), said once in the log. The page: `src/crm-files/UploadSettings.tsx` (the card and the warning), `upload-space-words.ts`. Tests: `agent/crm-files/upload-settings.test.ts` (a pretend CRM with the real record check), `upload-client.test.ts`, `src/crm-files/upload-settings.test.mjs`.
  - **Downloads of files over 100 MB through Google's Drive API (o813f, 12 Nov 2026; Shubham's order relayed by the Assistant: he accepted the upload token's risk and asked for files over 100 MB without Google's virus-scan page; Lead's conditions)**: the CRM's own download (`GET /org/files/:id/raw`, sam-crm-be serveFileRaw) fetches the public link, which answers Google's "can't scan this file for viruses" page in place of a file over 100 MB, and buffers the whole file. ONLY a record over `DRIVE_API_OVER` (100,000,000 bytes, its CRM `fileSize`) that the CRM keeps in Google Drive is now read through Google's Drive API, by every way the app reads a CRM file (the page's download and preview `GET /file`, the in-app drive's ranged 4 MiB blocks `fileBytes`, the WebDAV drive, a `.driveignore` file): `files.get?alt=media` with the CRM's own Drive token (`org/upload/gdrive-token`), download only, Range requests (`bytes=0-` for a whole download, which goes on from the byte it had when the line breaks, `bytes=N-`, 3 tries in a row; one range per drive block), identity encoding. Every other file goes through the CRM's own download as before. The CRM still decides what may be read: the file must be in the CRM's own list for this account (`findFile`, which also hides projects it may not open), the Drive id is the one in the link the CRM keeps for THAT record, read as the CRM's own download reads it (`driveIdOf`: `/file/d/<id>`, `open|uc|thumbnail?id=<id>`, `lh<n>.googleusercontent.com/d/<id>`, an id of 20 characters at least), and the CRM must say yes for that very file right before the first Drive read (`GET org/files/:id/versions` answers 200; the CRM has no `GET org/files/:id`; kept 60 s per file): 404 (`DOWNLOAD_WORDS.notShown`), 403 (the CRM's own words), signed out or no answer stop the read, and nothing is read from Drive. The token stays in the agent's memory, goes only to `https://www.googleapis.com` in the Authorization header (`tokenMayGoTo`), and is never logged, written, answered or shown. Google keeps its virus decision: `acknowledgeAbuse` is never sent; a file Google marked as harmful (403 `cannotDownloadAbusiveFile`) is refused in plain words (`DOWNLOAD_WORDS.harmful`) and the CRM's download is NOT tried instead. Read through the CRM's download, as before: a link that is not Drive's, an account the CRM gives no Drive token (no upload permission; asked once a minute), a file the token does not see (404), a Google Docs file (403 `fileNotDownloadable`), Google still failing after the tries. There, Google's virus-scan notice in place of the file is refused in words (`DOWNLOAD_WORDS.scanPage`), never handed over as the file (an HTML file is still an HTML file). The old way is kept as a setting: the file `crm-download-via-crm.on` in the agent's state folder sends every download through the CRM's own (read on every download, no restart). Not changed: the Windows drive host `crm-fs.exe` (C#; used only when the in-app drive can not run) still reads Drive's public link with `confirm=t`, and the CRM's own website still uses its `/raw`. Tests: `agent/crm-files/download-api.test.ts` (a 120 MB file through the route, the in-app drive and WebDAV; a cut line; the threshold: 50 MB and exactly 100,000,000 bytes never touch Drive; the CRM's yes per file: 404, 403, no answer; harmful; no token; 404/Docs; 401/503; the token in no log, error or answer and sent nowhere else; the setting), `google.fake.ts` (alt=media, ranges, failures).
  - **The Marketing Projects folder (oe692, 14 Nov 2026; Shubham, relayed by the Assistant: "one more folder in the mounted drive called Marketing Projects")**: the CRM marks a regular project as a marketing one with its own `project_type` (`general` | `marketing`; `GET org/projects` answers `projectType`; the CRM's Projects page labels it). The drive has a top folder `MARKETING_FOLDER` ("Marketing Projects", id `cat:Marketing Projects`) beside the categories and "projects", ALWAYS (empty when the CRM has no marketing project). It holds the projects whose type is `marketing`, which are then not under "projects" too (`homeOf`: the project node's parent, the breadcrumbs, search's and the chat's crm_files "where": `Marketing Projects / <project> / <folders>`). Inside, a marketing project is a regular CRM project: its folders are its file groups, a new folder is `POST org/file-groups`, a new file is a CRM record `folder: projects, source: project:<id>, group_id` (the CRM's Projects page shows them), rights as any project. The folder itself only reads the CRM: at its top nothing can be put, made, renamed or moved (rights all false; "New things go into a project or one of its folders."); new projects are made in the CRM. A CRM category (a file's `folder` tag) of the same name, in any case, is shown inside it, never as a second top folder. Every way the drive is shown has it (the /drive page, the in-app drive, WebDAV, `.driveignore` walks, Keep on this PC by node id). The old way is kept as a setting: the file `crm-marketing-folder.off` in the agent's state folder (`marketingFolderFile`; read on every listing, no restart) puts every project back under "projects" and removes the folder. Tests: `agent/crm-files/marketing-folder.test.ts` (always there; the marketing project with its folder and file; a new folder and file are that project's CRM records; reads only, nothing at its top; the setting; a same-named category; search and find; the in-app drive's paths); the top-level lists in `service.test.ts`, `routes.test.ts`, `winfsp-crm.test.ts`, `winfsp-live.test.ts`, `dav-crm.test.ts`. **The .NET host too (o9d2a, 14 Nov 2026; the Assistant for Shubham: "add the same Marketing Projects rule to crm-fs.exe so Y: shows Y:\Marketing Projects\1Cal video")**: the Server's Y: is served by `crm-fs.exe` (`crm-fs/Program.cs`), which builds its OWN tree from the CRM proxy, so it had no such folder. It now makes the same one (`MarketingFolder`, there even when empty): projects whose `projectType` (or `project_type`) is `marketing` go under it, the rest under "projects"; `IsProjectTop`/`UnderProjectTop` let a new folder (a group), a group's rename, a file's move and the groups' preload work under either top, and only at a real project's folder (it has a Pid; a category of the same name never is). Nothing can be made at the folder's top (no Pid, no Gid). The setting is the same file: the agent passes its path in `CRM_FS_MARKETING_OFF_FILE` (mount-win.ts), and the host looks at it on every rebuild (20 s). Pending saves follow a project that moves between the two tops: they keep its id (HomePid), not its path. Test: `drive-host.test.ts` (the host is told the setting file's path); the host itself is checked by its build (0 warnings) and on Y: after the publish.
  - **The in-app drive: one context per HANDLE (F-418 step 1, bug B1, 4 Dec 2026; fix on wt/inapp-ctx-fix off 0e38e8d):** the in-app WinFsp drive (`winfsp-native.ts`) keeps one entry per OPEN HANDLE in its context table and deletes it at Close. WinFsp gives every handle its own context only when the volume parameters say so: `UmFileContextIsUserContext2`, **bit 16** of `FSP_FSCTL_VOLUME_PARAMS.Flags` (WinFsp's own header, `winfsp/winfsp`, `inc/winfsp/fsctl.h`: "user mode: FileContext parameter is UserContext2"; bit 17 is `UmFileContextIsFullContext`, NOT used here). Without it WinFsp hands the context of the FIRST open to every later handle of the same file or folder, so the Close of a second handle (a preview, an antivirus scan, the indexer, a second program, `ls` statting the folder it lists) deleted the context the first handle was still using and its next Read or ReadDirectory failed with "No such file or directory" for good: three readers of one file failed 99.7 % of their reads, a held handle broke when another process read the same file, and a folder of more than 400 entries (a second ReadDirectory call; `LIST_PAGE` 400) ended its listing with an error (found by the F-418 proof on a scratch letter with the real WinFsp). Fix: `volumeFlags(readOnly)` (exported, with `VOLUME_FLAG_BITS`) sets bits 1, 2 and 16 (and 9 for a read-only volume). Tests: `winfsp-flags.test.ts` (no WinFsp needed: the bit numbers, the Flags word, no stray bit, the Open/Close table pinned) and `winfsp-context-live.test.ts` (REAL WinFsp on a spare letter, skipped with its reason unless Windows + WinFsp installed + `SAD_WINFSP_LIVE=1`; every test drive carries the volume label "agent drive", set through the worker data, never the real label: three readers of one file, a held handle + a second reader, a 850-entry folder listed page by page while another handle on it opens and closes, a folder that a program WATCHES (the handle Explorer keeps on the folder it shows) listed in full from another process; and, with "Save into the drive" ON (a spool), by SHA-256: (a) a read handle held while a second process saves 20 MB over the file, (b) a writer first and a reader reading before the first write, (c) two processes holding one file open for write, one appending, (e) a read handle held while another process renames the file; 0 failures; with bit 16 removed every one of them fails: readers ENOENT, a write refused (EROFS) or SILENTLY never committed, and a watched folder listing nothing: his Explorer symptom "the folder cannot be opened a second time"). Nit C2 of Agent 14's read, which bit in case (e): a rename now also moves the path held by every OTHER open handle on that file (`renamePaths`, case-insensitive), so a held read handle goes on after the file is renamed. Job A of F-418 block 1 (5 Dec, nits C7/C8): the rule is the exported PURE functions `pathAfterRename` / `renamePaths` in `winfsp-native.ts` (the path itself, or a path inside the renamed folder (`from` + backslash + the rest, keeping its spelling), case-insensitive; a sibling that only STARTS like the renamed name does not move), unit-tested in `winfsp-rename-paths.test.ts` so the mutants die in normal CI; the live case (f) found that WinFsp itself REFUSES (Access denied) to rename a folder while a handle is open on a subfolder inside it, and the rename works once the handle is closed, so the prefix rule is a defensive default that nothing reaches today.
  - **The OS picks the drive method; nothing switches it by itself (F-418 job B, 5 Dec 2026; Shubham: "keep one method for windows dont remove anything jsut in the /drive structure everyhting detect os and apply methos"; on wt/drive-os off cf4a99c, the published build 2026.12.04-2349):** the drive's method is decided by the SYSTEM, not by a page and not by what failed. **Windows = the in-app drive (WinFsp inside the app), always. Linux = the app's own WebDAV server mounted by gvfs (unchanged). Mac = no drive**: the status says "There is no CRM drive for Mac yet. The files can still be browsed here." (`CRM_FILES_REASONS.noMacDrive`, `method: 'none'`). Every status carries `method` / `methodName` (and `problem`, `notice`; `driveName` is F-421's) so the page says what the method IS and has no picker: `shared/crm-files.ts` (`CrmMountStatus`, `CrmMethod`, `CrmDriveFix`, `CRM_DRIVE_FIX_LABELS`). **No silent fallback, ever (S4/S9a rewritten):** `mount-win.ts` `via()` has no "Automatic": the flags that sent the next start to another way (the host program blocked, the in-app drive broken) are GONE, and the old `via` the page used to save in `crm-drive.json` is no longer read or written. An in-app drive that cannot start leaves the status with a plain reason and ONE fix, and nothing else is tried until the person presses it: WinFsp missing = `install-winfsp` (the PC dependencies panel installs it; not a CRM-files route), the letter held = `other-letter` (`GET mount/letters`, `POST mount/letter`), the breaker's OFF or any other failure = `use-in-app-again` (`POST mount/driver {via:'native'}`); waiting for the CRM sign-in is no problem (`problem: null`, `reasonCode: 'crm-signin'`). **The way "program" and "windows-webdav" stay in the code** (Program host crm-fs.exe; Windows' own WebDAV mapping) but are reachable ONLY through the key `"crmDriveMethod"` in the agent's **config.json** (`"in-app"` (also a missing key) | `"program"` | `"windows-webdav"`; `agent/config.ts` validates it: a wrong value is IGNORED with one plain log line and a notice on the drive card (Delta D3 below; every other key stays strict); hand-edited, read at the agent's start; NOT shown on /drive, no route sets it; then that way only, with no fallback to another, `problem.fix` null). **`POST mount/driver` stays** for old callers: `{via:'native'}` and `{via:'auto'}` both mean "use the in-app drive again" (forget the breaker's OFF and its count, take down what is held, start); `{via:'winfsp'}` and `{via:'webdav'}` answer 409 with `CRM_FILES_REASONS.methodByOs` and change nothing. **B2, the crash breaker counts, it does not judge:** the marker `inapp-drive-running.json` found at the agent's start (and not older than the PC's last start, S9a3) is ONE unexplained stop (a hard kill, a crash, a task ended): it is COUNTED (`stops` in `crm-drive.json`, the ISO times of the last four), the status carries a plain `notice` ("The app was stopped while the in-app drive was up (time), so the drive is being started again. If that happens a second time within an hour, the drive stays off until you turn it on again."), and the drive is started AGAIN the same way. The second one within an hour (`CRASH_LIMIT` 2, `CRASH_WINDOW_MS` one hour) or the third within a day (Delta D2), a stop dated in the future not being counted, sets `crashed` = the in-app drive is OFF with the fix `use-in-app-again`, across restarts, until the button forgets the OFF and the count; a clean stop (S9a4: the marker is removed first and synchronously) and a marker from before the PC's start count for nothing. A clean stop does not clear the count: it is a count of stops within the hour, so two hard stops an hour apart or less are a pattern even with a clean run between them. Linux's status carries `method: 'webdav'` and its reasons as `problem` with no button (nothing on a page fixes gvfs or a missing desktop). Not done here: the volume label / drive name (F-421, job C).
    - **Delta D (Agent 14's read of 36f196d..221cb78, 5 Dec 2026; one commit on top of 221cb78):** **D1 the old flag is migrated once.** Before F-418 the breaker kept ONE timestamp, `crashed`, and switched the in-app way off at the first find. A `crm-drive.json` that still has `crashed` and NO list `stops` is that: ONE stop, not a pattern. At the agent's start (in-app drive made here only): the flag is cleared, the stop is counted at the flag's own time when that is within the hour (older, from the future or unreadable: not counted), the plain notice is shown and the drive is started again by the normal start; where WinFsp is missing the status says so with `install-winfsp` and nothing else is tried. A flag that comes with its list is this breaker's own OFF and is never migrated (only the button clears it). The Server's own file (`saves`, `on`, an old `via`) has nothing to migrate. **D2 a fault less often than hourly:** the second rule is `CRASH_DAY_LIMIT` 3 counted stops within `CRASH_DAY_WINDOW_MS` (24 h) beside 2 within an hour; the counted list is bounded to the newest `CRASH_KEEP` 6, a stop older than a day or dated in the future is dropped; the rule is the pure function `countStop(prior, now)` (unit-tested). The OFF words say "twice within an hour, or three times within a day". **D3 a wrong `crmDriveMethod` never takes the agent down:** `config.ts` ignores the value (= "in-app") and sets `crmDriveMethodNote` (not stored, never written back; the typo goes with the next rewrite of the file), `main.ts` logs it once with `log.error` (names the key, what was written and the allowed values), and it travels agentic -> `createCrmFilesModule` (`driveMethodNote`) -> `createWinMount` (`configNote`) to the in-app drive's `notice` on the drive card, shown also when the drive is down. EVERY OTHER key stays as strict as it was (a wrong one refuses to start). **D4 known limit (not changed):** the PC's start time is `now - os.uptime()`; with Windows Fast Startup the uptime counter is not reset by a shutdown, so a marker left by a shutdown can look newer than the boot and be counted as one hard stop (a notice at the next start; the day and hour rules need more than one). **D9:** a stop is counted at the time it is DETECTED (the next start), not when it happened. **D7:** four tests pin source text (the service default, the config wiring, the Rename callback, the no-flag guard); kept, a behavioural replacement costs more than it gives.
    - **The drive's NAME, and one drive per instance (F-421, 5 Dec 2026; Shubham: "give the drive names, such as Shubham Agentic Build or Shubham Agentic Dev ... I want to know the source of the drive from the name itself. The drive letters can be anything", and "the agent can create however many drives he wants to test but it should be labeled agent drive"):** `agent/crm-files/drive-label.ts` `driveLabel()` is the one function that names a drive in the file manager (its WinFsp volume label), at most `CRM_DRIVE_LABEL_MAX` (31) characters (WinFsp's label is 32 UTF-16 units with the end mark). **A test, rig or scratch mount is "agent drive", always** (`CRM_AGENT_DRIVE_LABEL`): by the explicit mode `'test'`, by default in a test run (node's test runner sets `NODE_TEST_CONTEXT`), or because a rig set `SAD_DRIVE_LABEL` (its own words, but a name that looks like the real one or like the old "CRM files" falls back to "agent drive"; the real mode never takes a rig's word). **The real app's drive** is "Shubham Agentic Build" (the folder the app runs from holds a RELEASE.json: the published build) or "Shubham Agentic Dev" (none: Dev, also dev:try); a third copy that names itself with the optional environment variable `SAD_INSTANCE` is "Shubham Agentic <name>" (the one new knob: nothing else on a PC tells two builds apart, and SAD_HOME is set by some installs for the ONLY instance). Build or Dev is the app's own rule, `build.ts` `readRelease()` / `kindOfRoot()`, which `createBuild` uses too (no second rule). **Wiring:** `crm-files/index.ts` passes `driveName: driveLabel({ root })` to `createWinMount`, which hands it to the in-app drive (`createWinNative` option `label`; a mount nobody named is "agent drive": the old hard-coded "CRM files" and `VOLUME.label` are gone) and says it in `status().driveName` (the in-app way only: the program has its own label and Windows names a WebDAV mapping by its address, so neither claims the name). The page says the NAME (`driveName`), not the letter; the letter stays a setting and Y: is only the default. **One drive per instance, whichever way:** `start()` was already one at a time (`starting`) and makes none while a drive is up; new, the settings that take the drive down and bring it up again (letter, "Save into the drive", the way) are serialized with each other and first wait for a start that is still going, so a drive that is still starting can no longer be left behind on the old letter while a new one is made (found while pinning it: `setLetter` during a start in flight orphaned the first drive). **The Build and Dev side by side on one PC:** each is its own process with its own state, letter and name; the second one NEVER takes a letter that is held (it says "letter taken" with its one fix, "Use another letter", and the Build keeps Y:) and never fights for it; test, rig and scratch mounts are as many as anyone needs. **NOT done, proposed:** (1) the Windows WebDAV mapping's friendly name is a per-user Windows setting (`HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\MountPoints2\<the ##server#share key>`, value `_LabelFromReg`): NOT written without his word (the app does not change Windows settings today); for a TEST mapping it would be allowed and removed with the unmap. (2) Linux gvfs: `gio mount` has no display-name option; GNOME Files names a DAV mount "<last part of the address path> on <host>" ("crm on 127.0.0.1"), so the only way to show the name is to make the DAV base path the name, which changes `CRM_DAV_BASE` that the Windows WebDAV way and the tests share: not built, and not testable here (no real gvfs); the Linux status carries no `driveName` (it would be untrue).
  - **The Users folder (F-408, 4 Dec 2026; Shubham: "Users Folder is what we require in the crm files ... along with all folders we should have Users folder with all crm users", "the users is just a place with everyuser to do whatever they want to keep with any folder level nesting and on delteing nothign delting only disabled", then "i need to implemnt the users fodler today itslef"; and on the sharing: "Keep everything open, don't keep anything locked and keep a setting for it in the /drive route. In the app.")**: the drive side (agent/crm-files/users-space.ts; the CRM side is sam-crm-be's personal spaces, `CRM-STATE.md` section 5 of the Users-folder state in C:/saw/users-folder-20261203). A top folder **"Users"** (a view, like Marketing Projects) holds one folder per person the caller may see: a member sees ONLY their own, an organisation administrator (`GET org/me` role `admin`) every member of `GET org/members` except client seats; the folder name is the person's name made safe for a file name (no `/` or ``, no control character, at most 100 characters; two people with the same name in any case each get " (<the LAST 6 characters of the id>)" and more characters until no two names are equal and none equals a person's own plain name, the same names whatever the order of the CRM's list (the CRM's user ids are UUID v7: their START is a clock, so the first 6 or 8 characters repeat for hours or a minute; their END is random; the Windows/WebDAV view uses the same rule, `idTail` in `dav-crm.ts`, 8 characters of the end for the Users folder's ids and growing)). Inside a person's folder: their folders and files to ANY depth, built from the CRM's flat lists (`GET org/file-groups?space=<U>` and `GET org/files?space=<U>&all=true`, paged on if the CRM pages them anyway), and, last, a read-only **"Disabled"** folder. Ids: `usr:root`, `usr:<U>`, `ugrp:<U>:<G>`, `ufile:<U>:<F>`, `udis:<U>`, `udgrp:<U>:<G>` (the kinds of the page are the old ones: the top a `category`, a person a `project`, a folder a `group`). The service layer does it all (`createUsersSpace`, called from service.ts `childrenOf`, `findFile`, `upload`, `version`, `folder`, `rename`, `move`, `remove`, `save`, the upload parts' `check` and `finish`), so the page, the WebDAV drive (dav-crm.ts), the in-app WinFsp drive (winfsp-crm.ts), the spool and the uploads in parts all see the same thing. **Off by default in the service** (the option `usersFolder` left out = no Users folder, so every caller that does not ask for it works exactly as before); the agent passes `usersFolderFile` (index.ts): ON unless the file `crm-users-folder.off` is in its state folder. Search, "Keep on this PC" and the synced folder do not carry the Users folder (a first cut, see below). Names of people and files are never logged: ONE helper, `personal-log.ts` (`logName`, `logWhy`, `logPath`, `logPathError`, `logError`), is used by every log line that could name an item (`dav-crm.ts`, the uploads in parts `uploads.ts`, the spool `spool.ts`, the in-app drive's worker `winfsp-native.ts`), and a census test pins that no log line of `uploads.ts` / `spool.ts` carries a raw name or a refusal's words.
    - **Feature detection.** Before the CRM migration has run, every call that names a space answers 400 "Personal spaces are not switched on yet": then the Users folder simply is not shown (no error, nothing logged), the CRM is asked again after 10 minutes (`USERS_RECHECK_MS`), at each mount (re)start, and when the signed-in account changes; once on, the caller's role is asked again after 60 s (`ME_RECHECK_MS`, one `GET org/me`: a demoted administrator stops being offered everybody's folders, a client seat or a person no longer in the organisation loses the folder, an unclear answer keeps what is known) and a detection that was in flight when the account changed writes nothing; any other unclear answer (a 500, the CRM busy) is asked again after a minute. A client seat has none. So the app can be published BEFORE the CRM is deployed: against today's live CRM there is no Users folder.
    - **Who sees what is the CRM's own rule** (the person, and any administrator; anyone else: 404 `Not found` / `File not found` / `Group not found`, shown as nothing, not an error). The drive does not ask the CRM about another person's space for a member at all.
    - **Operations in a person's space** (the same through every front end): new folder `POST file-groups {space_user_id, name, parent_id?}`; new file (the bytes to Google Drive the CRM's usual way, then `POST files {space_user_id, file_name, file_key, file_url, group_id?, ...}`); save over a file `POST files/:id/version` (every save is a permanent new version); rename; move inside the person's own space only (`PATCH files/:id/group`, `PATCH file-groups/:id/move`); read `GET files/:id/raw` (and, first, Google's Drive API with the CRM's own sign-in: a personal file is read through the Drive API whatever the download setting says, because a Locked file has no public link; the CRM's own download is the fallback). Refused in plain words: a move to another person's space, into a project's folder, or into Disabled; a project's file into Users; a new thing at the top of Users; a rename of a person's or the Users folder. The CRM's refusals are shown with their words ("The CRM refused this folder (400): Folders in a personal space can only go 1000 levels deep"). Lists are kept for the service's TTL, but a change in a space clears that person's lists and moves `generation()` at once, so a drive drops its kept listings.
    - **DELETE = DISABLE, nothing is removed.** In the Users subtree only, where the drive refused a delete (WebDAV 403 / the in-app drive's access denied), a node that carries `rights.remove` (an enabled personal file or folder) is disabled: a file `PATCH files/:id/disable`, a folder `PATCH file-groups/:id/disable` (the CRM hides the folder and everything inside it and keeps them where they are). The item leaves the normal view. A delete of anything else (a project's file or folder, a category, the root, the top of Users, a person's folder, something already disabled) is refused as ever (`nodelete`, the old words). No call of this code removes a row or can: there is none (the fake CRM's row counts only ever go up in the tests, and a test checks that no `DELETE` is sent). The service's `remove` method exists only when the Users folder is asked for (the option `usersFolder`), so a service made without it still has no delete-like method (the old test "has no delete at all" passes unchanged).
    - **The "Disabled" folder** in each person's folder: the CRM's hidden items (`?space=<U>&disabled=true` for both lists): the roots first (items whose folder is not itself disabled), anything inside a disabled folder under it. Read only. **Restore is an administrator's act**: moving an item OUT of Disabled into the PERSON'S folder (the top of it) becomes `PATCH files/:id/restore` or `PATCH file-groups/:id/restore`; the CRM puts the item back where it was and restores a folder with EXACTLY what it hid; any other destination is refused in plain words ("Restoring puts an item back where it was. Move it to the person's own folder (the top of it) to restore it."). A person's own Disabled view shows the move out only to administrators (`rights.move`), and the same move by a person is sent to the CRM and answers its sentence ("The CRM does not allow restoring this file: Only an organization admin can restore a personal item."); a 409 shows its sentence ("Its folder is disabled. Restore the folder instead.", "It was hidden with a folder above it. Restore that folder instead."). There is no other gesture: no "Restore" button was added.
    - **"Users files: Open | Locked"** (his answer, 4 Dec): `Open` (the default) = a NEW personal file is uploaded exactly the way every other CRM file is (the CRM's own sharing policy applies to its Google Drive copy); `Locked` = a NEW personal file is pushed to Google Drive with link sharing OFF and is read back through the Drive API with the CRM's own sign-in (the CRM's own file preview will not open it). The setting is `crm-users-files.json` `{ "files": "open" | "locked" }` in the agent's state folder, read on every use (a bad or missing value, or an unreadable file, is Open), a getter in the service options (`usersFiles`, like `downloadVia`), changed only by `POST users/settings {files}` (owner only: not one of `STAFF_NAMES`, so another signed-in person gets 403; CHANGING it (POST) also needs `requireCrmHuman(auth, req, true)` (a signed-in PERSON who is an app administrator: the person-less machine caller, which a chat that reads the app's token acts as, a chat key and a request with no sign-in are refused) and `auth.isFirstOwner`, the pool's pattern; `GET users/settings` answers `{ files, on, crm }`). Switching changes only NEW uploads and new versions of personal files: nothing already uploaded changes (this code cannot un-share a file: that is done in Google Drive); a project's file is shared as ever. The shared line with the pool chain: `pushToDrive(name, type, stream, size, share = true)` and `driveDone(done, share = true)` with `if (share) await sharePolicy(driveId)` are the SAME three lines as on wt/pool-s1-s2, so the two branches merge cleanly. The card on the CRM files page (src/crm-files/UsersFilesCard.tsx) says what each choice means, that Locked files open only through this app, that an administrator can still see them, that "Hidden is not locked" (every administrator can open anyone's personal files) and that switching does not change files already uploaded.
    - **Not done in this cut, said plainly:** the Users folder is not in "Keep on this PC" (pins) or in the synced folder on this PC (they carry the whole accessible tree to a PC's disk: for an administrator that would copy every member's personal files, a decision for him); search does not look in it; the page has no delete or restore button (the drive front ends do the delete and the restore); an upload in parts whose first try landed without its answer may be recorded twice under two names (the project way looks the key up in its own list; the personal lists are not searched by key); nothing was run against a real CRM, a real Google Drive, a real WinFsp mount or a Windows drive.
    - **Tests (F-408 drive):** `users-folder.test.ts` (58 tests, a fake CRM that answers the personal-space calls with the CRM's own words, a fake Google Drive, made-up people, no network) and `src/crm-files/users-card.test.mjs` (4 tests: the card's words and wiring). They cover: member vs administrator vs client seat, names (duplicates in any order, odd, long), 20 levels deep, every operation through the service, WebDAV and the in-app drive, delete = disable with row counts that only go up and no `DELETE` ever sent, a delete elsewhere refused with the old words, the Disabled folder (a person read only, an administrator restores, the 409 sentences), feature off (400, 404, the switch, a CRM going back off), refusals with their words, a stale list refreshed, Open | Locked (Open shares, Locked does not and reads through the Drive API, a bad or missing value is Open, a project file always shared), the parts upload check and finish, no names in the log. 93 mutants of the privacy views, the delete mapping, the restore rule, the feature detection and switch, the refresh and the share flag, and (delta 1) the names, the card words, every log site, the settings route, the role re-check and the restore check: all 93 killed (the runner and the list are kept with the state file in `C:/saw/users-folder-20261203/drive`). The whole of `agent/crm-files` (41 files) passes unchanged.
    - **Delta 1 (Agent 14's read of 66fbeb6 + ee6f8cf, 4 Dec):** V1 the folder-name suffix is the END of the id (the start of a UUID v7 is a clock) and grows until unique, in the agent and in the Windows/WebDAV view; V2 the card says that in Open anyone who has the link can open a file without signing in, that the setting is THIS PC's (another PC follows its own), and that Locked files open only for people who may upload files and can still be opened from the company's Google account; V3 no name in any log (the helper above); V4 the settings route's guard (test and mutants; human-only + first owner on POST; `crmproxy-callsites.test.ts` now lists `users/settings` among the raw routes, which the first cut had missed); V5 the role is re-asked after 60 s; V6 a restore by a hidden folder's id is checked against the caller's own right to that person's space first (the CRM's own sentence still answers the person's own non-administrator restore).
    - **Rename bug (4 Dec 2026, Shubham: "when i rename the fiel it doesnt get udpate", Y:\Users\...; fix on wt/users-rename-fix off 0e38e8d):** on Windows' built-in WebDAV drive (the default way on a PC where the host program is refused) the address carries a secret path part (`http://127.0.0.1:PORT/<secret>/crm/...`). `mount-win-dav.ts` took the secret off each request's own address but not off the `Destination` header that Windows sends with a MOVE or COPY, so `destinationParts` in `dav-crm.ts` answered 400 "That is not on the CRM drive." (Windows: "A device attached to the system is not functioning") for EVERY rename and move, in the Users folder and in ordinary project folders alike (since the built-in drive exists; the old tests sent a Destination without the secret). Fix: `createCrmDav` takes the option `prefix` (the secret part, passed by `mount-win-dav.ts`) and takes it off a Destination too. Found by running the real handler on a scratch port with the real Windows client on an unused letter (never Y:). Also: every refused or failed PUT, MKCOL, MOVE, COPY and DELETE-as-disable of the DAV front end writes ONE plain log line (`crm drive: MOVE was refused (412): <the handler's own fixed sentence, or the words of the error's code>`): never a name, a path or the secret (an error's own message can repeat a name and is not logged), once a minute per kind with a count of those not repeated, readings that fail are not logged, and the plain nothing-is-deleted refusal of a delete keeps its own older line; the Users line now reads "a new version of a file in the Users folder". A rename of a save that is still going up to the CRM (the spool's `sending` state, a few seconds) waits for it to arrive (up to 20 s, the option `sentWaitMs`) and then renames the CRM's own file; if it does not arrive in time it is refused (409, "That save is still going up to the CRM. Try again in a moment.") and nothing is lost; a save the CRM has refused and that is kept on this PC says so (409) instead of "going up"; a save that is only waiting is renamed inside the spool as before. Tests: `rename-bug.test.ts` (15 tests through the real built-in WebDAV server `createWinDav`, the real handler and the fake CRM); 20 mutants, 19 killed and one equivalent (the secret cut by `startsWith` without a slash gives the same result, a remainder must begin with `/crm`).
- Tests: `ports/parts.test.ts`, `gate.test.ts` (real sockets), `index.test.ts` (fake tailscale `fake-tailscale.ts`, throwaway certificate `test-cert.ts`), `links.test.ts`, `api.test.ts`.

## Stable ports per PC (order od91f, 11 Nov 2026; ports/stable.ts, ports/stable-proxy.ts, shared/stable-ports.ts)

Shubham: "for each PC, we want to have a port stable. So there is chat 1, chat 2, screen and updates." Every PC has four fixed ports, one per tab of its PC control
workspace. Opening one opens the app's own page straight at that tab; nothing else answers on it.

- **The table**: block n (1-99) = 51000 + 10 n + 1 (Chat 1), + 2 (Chat 2), + 3 (Screen), + 4 (Updates); + 5 to + 9 spare. All above Share all's 1024-49151, so
  Share all never takes one. 50126 (the CRM drive's WebDAV on Linux) is never handed out.
- **Who hands them out**: the Server, in `<state>/agent/ports/stable.json` `{v:1, pcs:[{id, name, ports, since, pending?, gone?}]}`: itself first, then the paired
  PCs in the order they joined (devices.json), each the first free block. A block is never handed out twice: a removed PC keeps its own (`gone`), so a saved link
  never opens another PC, and gets it back if it pairs again. A hand-edited file with two PCs on one port: the later one is left out and gets a free block.
- **Each PC's own settings**: config.json `stablePorts {on, share, chat1, chat2, screen, updates}` (the four together or none; a wrong value is an error naming
  the key, like every key). The Server sends the table in its hello (`stable`) and as a `{t:'stable', stable}` message whenever it changes; a member saves its
  own four. A member's hello says what it saved (`stableBlock`): an entry the Server made while that PC was away (`pending`) takes it when no other PC holds those
  ports, so a Server that lost its file gives every PC its old block back. Once settled, the Server's table wins.
- **Off by default** on every PC (`on: false`, `share: false`); never in test mode, never with `SAD_STABLE_PORTS=off`. On: a member answers on its own four,
  the Server on every PC's (one place that is always on). Each port listens on 127.0.0.1 and ::1 (`exclusive`), so the tailnet reaches it only through the Ports gate.
- **A port** (stable-proxy.ts): `GET`/`HEAD /` (exactly) answers `302 /pc-control?pc=<id>&view=<chat1|chat2|screen|updates>` (relative, `no-store`); everything
  else (the page, /agent-api, WebSockets) goes byte for byte to the app's page on this PC (SAD_UI_PORT, 5173; `localhost`, both families), Host and headers as
  they came, so the page server's rules hold as on 5173 (its Host check, the token only for the app's own pages, F-118's sign-in; the sign-in cookie is the host's,
  whatever the port). The page not answering: a plain 502 that says so.
- **The clash check**: before listening, what listens now is read (the Ports scanners); a port another program holds is never moved: its state is `taken`
  with the program and PID, the log says `stable port 51042 (<PC> · Chat 2): node (pid 8120) holds it. It is not moved ...` once per change, and it is tried
  again every 30 s (only what is wanted and not answering). A failed listen (EADDRINUSE the scan missed) is `taken` too; another program on the other loopback
  (::1) closes ours on 127.0.0.1 as well (a visitor through the gate, which dials both, could reach it); EACCES (Windows' excluded ranges) is `reserved`.
  50000+ is also Windows' range for temporary ports, so a clash after a restart is possible: the page names the program and Change moves the block.
- **On Tailscale**: with `share` on, Ports (index.ts option `stable`) shares the ports this PC answers on through its own gate, whatever its mode (Off too),
  with no settling or probe (they are this agent's own pages); block.ts never blocks them as the app's (`pagePorts`); they are never in `chosen`. Off again,
  their entries go. Never Funnel, never `serve reset`.
- **Routes**: `POST /ports/stable/settings {on?, share?}`; `POST /ports/stable/change {pc, ports}` (the Server only; 400 with the reason for four ports that
  may not be used: from 50000 to 65535, all different, none another PC's, none 50126; 409 for one a program holds on the Server now, a removed PC, or a member;
  404 for an unknown PC). Both answer `PortsState`, which carries `stable` (`StablePortsState`: on, share, unavailable, server, pcs with each port's state,
  error, at); every Ports route answers it with `stable` too.
- **The page** (Settings › Ports, `src/ports/StablePorts.tsx`): the two switches, a row per PC with its four ports, each port's state in words with a shape
  (Answering, Off, The Server answers, Held by another program, Kept by the system ...) and its link (the shared one by name, else the local one on this PC),
  the full sentence for a port in trouble, Change in the row (the Server only; the next free block offered), and the removed PCs folded away. The other lists
  of the page leave out the stable ports this PC answers on, and a member's Server card the Server's. Fixtures: `?mock=hub|member&ports=stable|nostable`.
- Tests: `shared/stable-ports.test.ts`, `ports/stable.test.ts` (the table, restart, a new PC, a removed one, the clash check, Change, a member, a lost
  Server file), `ports/stable-proxy.test.ts` (real sockets), `ports/index.test.ts` 15, `config.test.ts`, `api.test.ts`.

## PC control's Ports tab (order oc0ae, 13 Nov 2026; pc-ports.ts, shared/pc-ports.ts, src/pc-control/PcPortsPanel.tsx)

Shubham: "Can you make a ports button in the pc control next to updates please so i can see all ports also it should show the full tailscale url". READ
ONLY: nothing here opens, closes, shares or changes a port (that stays on Settings › Ports).

- **The report** (`PcPortsReport`): one PC's own view of its ports, from its Ports state: its tailnet name and IP, when it last looked, and rows (`PcPortRow`:
  port, group, what, program, listening true/false/null, sharedBy ports|gate|other|null, address, url, serverUrl, note). Groups, in the page's order: the app's
  own ports by name (`knownAppPorts`: the page, Dev 5174, the API, the chat host and RustDesk direct always; the links, discovery, the Ports gate, hbbs, hbbr and the
  guard when they listen or are shared), its four stable ports with their state, the other Tailscale entries (443 = the main page), then every other program.
  `address` = `https://<tailnet name>:<port>` for every port (null while the name is unknown); `url` = the link that opens it now, only from its own Tailscale
  share (by name, else by IP); a PC that cannot see its ports (Tailscale down, test mode) says `listening: null`, never false.
- **Route** `GET /agent-api/pc-ports/pcs/<id>`: not a scoped mount, so the owner only (403 admin-only for anyone else, like every route that talks to the PC);
  only GET, nothing after the ID (400); an ID that is not a PC 404. The PC's own ID: its report. The Server, another ID: it asks that member over their link on
  a `pc-ports-v1` stream (one request line `{protocol:1, targetId}`, one answer line `{ok:true, value}` or `{ok:false}`; 10 s, 256 KiB) and adds its own links
  to that PC's stable ports (`serverUrl`: the Server answers every PC's when they are on). A member asked about another PC: 409 (use the Server's page).
- **A member** serves the stream to its pinned Server only (the link stamps `from`), only about itself, and only once per stream.
- **Unknown, said so**: no link to the PC (`offline`), a build without the stream (`unsupported`: update it from its Updates tab), a wrong, late or garbled
  answer (`offline`). Then the rows are that PC's stable ports from the Server's table with the Server's state and links, `listening: null`, and the last
  tailnet name it said.
- **Checked twice** (`cleanReport`, by the Server and again by the page): the right PC, known words, bounded sizes, at most 400 rows; a bad row is left out;
  a link is kept only when it is http(s) to a `*.ts.net` name, a Tailscale IPv4 (100.64.0.0/10) or IPv6 (fd7a:115c:a1e0::/48), with no user, path, query or fragment.
- **The page** (order obb9e, 13 Nov: "add the tab instead of keeping ports one below other"): below the PC's Tailscale name and IP and Refresh, the groups
  are sub-tabs with their counts (This app, Stable ports, Shared, Other programs; only the groups that PC has), one shown at a time; two by two on a phone,
  one row from 640 px. The last one chosen is kept in this browser (`sad-pc-ports-group`; a PC without it shows its first). The old stacked list stays as
  the "One long list" switch in the tab, off by default (`sad-pc-ports-stacked` = "1"), with "Other programs" folded as before.
- Tests: `shared/pc-ports.test.ts`, `pc-ports.test.ts` (self, member over a real stream pair, off, older build, liar, silent, garbage, IDs, the member's
  refusals, the route), `pc-ports-api.test.ts` (owner 200, anyone else 403), the page's `src/pc-control/ports-report.test.mjs` and `workspace-tabs.test.mjs`
  (Ports after Updates, the owner's only), and `src/pages/phone-width.test.mjs` (360 px, PC control's own scroll box included).

## PC control's SSH tab: a live SSH terminal (orders o1fa0 + o2915, 14 Nov 2026; pc-ssh-term.ts, shared/pc-ssh-term.ts, src/pc-control/PcSshPanel.tsx)

Shubham: "now add a tab ssh in the pc control please", then "no iw wnat to use it in the app it self". The SSH tab (after Ports, the owner's only) opens a
live SSH session to that PC in the page. THIS PC's agent (normally the Server's) runs its own ssh client with its own key in a pseudo-terminal (node-pty,
ConPTY on Windows) and streams it: the key and any password never reach the browser; the page is a screen and a keyboard.

- **Human only** (the PC screen's and phone control's rule, `requireCrmHuman(auth, r, true)`): `POST /agent-api/pc-ssh/pcs/<id>/session {user, host, port}`
  needs the signed-in CRM administrator's own session; a chat tool (`x-sad-chat-key`) is 403 `not-yours`, nobody or an ended session 401 `sign-in`,
  anyone else 403 `admin-only`. It answers a one-use ticket (32 random bytes, 30 s) and the fingerprints this PC's known_hosts has for that host and
  port and for the host on port 22 (plain, `[host]:port` and hashed lines). Not a scoped mount, so the API's owner gate applies too.
- **The terminal**: WebSocket `/agent-api/pc-ssh/terminal?ticket=<t>`, admitted only for the same sign-in (session id and person) and only once. Text
  frames: page → `{t:'in', d}` (≤ 64 KiB) and `{t:'size', cols 2-500, rows 1-300}`; agent → `{t:'out', d}` and once `{t:'exit', code, reason}`.
  The ssh runs as `ssh -i ~/.ssh/id_ed25519 -o IdentitiesOnly=yes -o ServerAliveInterval=30 -o ConnectTimeout=15 -p <port> <user>@<host>` (the key
  only when that file exists), argv only, never a shell; TERM=xterm-256color. Closing the socket (Close, another tab, leaving the page), the sign-in
  ending (auth.track) or the agent stopping ends it: `kill()` on that pty's own handle, never by name or tree. At most 4 sessions at once (429).
- **Only the tailnet**: the host is a Tailscale IPv4 (100.64.0.0/10) or a `*.ts.net` name; the user a plain login name that can never be read as an
  ssh option (starts with a letter or digit; letters, digits, . _ -); the port 1-65535. 400 otherwise; 404 for a PC this agent does not have.
- **The form**: `GET /agent-api/pc-ssh/pcs/<id>/target` fills it with the last target used for that PC (`<state>/agent/ssh/targets.json`, saved
  when a session opens), else the PC's Tailscale address from its link (port 22, user empty). Host keys: OpenSSH takes a PC's key on another port
  without asking when the same key is known for the bare host (port 22); it asks only for a new or different key, and that answer is Shubham's.
- Nothing about SSH itself is changed here: no config, no key.
- **The read-only status** (order o1fa0's second slice; pc-ssh.ts, pc-ssh-read.ts, shared/pc-ssh.ts, src/pc-control/SshStatusCard.tsx), on the same
  mount: `GET /agent-api/pc-ssh/pcs/<id>/status` answers `PcSshReport`: OpenSSH installed (Windows: `sc.exe query/qc sshd`; Linux: `systemctl show`
  of ssh.service, ssh.socket, sshd.service, or /usr/sbin/sshd), running ('socket' = systemd waits for a connection), at boot, its ports and where they
  listen now (netstat; /proc/net/tcp and tcp6), password login (PasswordAuthentication, or keyboard-interactive with PAM), root login, AllowUsers and
  AllowGroups, the keys it accepts for this agent's own user (and on Windows `administrators_authorized_keys`): type, `SHA256:` fingerprint and
  comment only, never the key, Tailscale's own SSH (`tailscale debug prefs` RunSSH), and the ready `ssh user@<Tailscale IP> [-p port]`. The settings
  come from `sshd -T` when it answers, else from the config files read as sshd does (Include in place and sorted, the first value wins, Port, ListenAddress
  and AllowUsers add up, Match blocks left out); a file it cannot read is said, never guessed. The Server asks a member on a `pc-ssh-v1` stream (as
  Ports; `answerOnce`/`exchange` from pc-ports.ts); off, older build or a wrong answer is said so. Checked by the Server and again by the page
  (`cleanSshReport`: the right PC, bounded words, the command rebuilt from its parts).
- **The Test** `POST …/pcs/<id>/test {}` (nothing else accepted): the Server connects to that PC's Tailscale address and SSH port from its own report,
  else the last terminal target used for it, reads the greeting line ("SSH-2.0-…", 5 s) and closes. Nothing is sent: no key, no login.
- Tests: `shared/pc-ssh-term.test.ts`, `pc-ssh-term.test.ts` (the human rule, the ticket, the session with a pretend pty, 4 at most, known_hosts,
  the saved target, the status/test routes), `src/pc-control/ssh-term.test.mjs`, `workspace-tabs.test.mjs` (SSH after Ports, the owner's only),
  `src/pages/phone-width.test.mjs`; the status: `pc-ssh-read.test.ts` (sshd -T, the config files, authorized_keys, systemd/netstat//proc, the Z800 as
  Agent 6 set it up, Windows not installed and locked), `pc-ssh.test.ts` (self, member, older build, liar, silent, the real banner probe on 127.0.0.1),
  `shared/pc-ssh.test.ts`, `src/pc-control/ssh-status.test.mjs`.

### The Assistant in the SSH terminal (order o68f0, F-242, 14 Nov 2026; pc-ssh-term.ts `assistant`, shared/ssh-assist.ts, ssh-text.ts)

Shubham: "We need you to have tools to do this please, so the users I give this access to can control this PC." The overlay Assistant (only that
chat: `isOrchestratorAgent`; for now only the owner of the app's: per-person, per-PC access comes with the Access tab, F-241) gets four MCP tools,
run on the Server (NEEDS_SERVER):

- `ssh_open {pc, user?, host?, port?}`: picks up the newest open session to that PC in its scope, else opens one on the Server with the last
  target used for that PC (targets.json; the PC's Tailscale address and port 22 when only that is known; user/host/port given only when nothing is
  known, saved then). It needs no page: an Assistant's session lives until ssh_close, his End session, ssh's own end, or 30 minutes with nothing
  typed. `ssh_read {pc | session, lines}`: the text (ssh-text.ts: the chats' screen model, agentic/screen.ts, with the lines that scroll off kept,
  2000 at most, and full-screen programs on an alternate screen of their own), the question it waits at, the cards, how many of his pages show it,
  why it ended (the last 8 ended sessions stay readable). `ssh_type {pc | session, text (one line; Enter after unless enter:false) | key, wait}`:
  answers the screen once the output has been quiet for 350 ms (wait: at most 15 s). `ssh_close`.
- **Scopes**: every session belongs to one: '@owner' (the signed-in administrator's pages and the owner's Assistant) or 'person:<id>'. A tool sees
  and touches only its scope's sessions; the page's list (`GET …/pcs/<id>/sessions`) and showing one (`POST …/session {attach: <id>}`, a one-use
  ticket as before; the socket first gets what it printed so far, the last 200,000 characters, and the cards that wait) likewise.
- **Never at a secret** (`promptKind`, on the last non-empty line of the screen): a password, passphrase, sudo, one-time-code (code, PIN, passcode,
  OTP…) or host-key (yes/no) question: nothing is typed, 409 `ssh-secret`, the Assistant is told to ask him to type it himself; only Ctrl+C, Ctrl+D
  and Escape (which answer nothing) are pressed there.
- **His tap for what destroys** (`destructiveReason`): a recursive delete (rm -r/-R/--recursive in any spelling, Remove-Item -Recurse and its aliases,
  rd/rmdir/del /s, find -delete or -exec rm), shutting down or restarting (shutdown, reboot, poweroff, halt, init 0/6, systemctl/loginctl poweroff
  …, Stop-/Restart-Computer), deleting a user (userdel, deluser, net user /delete, Remove-LocalUser, dscl -delete, sysadminctl -deleteUser),
  formatting or wiping a disk (mkfs*, mkswap, fdisk/parted/gdisk except listing, wipefs -a, dd or a redirect onto /dev/sd* and the like, shred
  /dev/…, format X:, diskpart, Format-Volume, Clear-Disk, cryptsetup luksFormat, zpool destroy, lv/vg/pvremove), a fork bomb or an encoded
  PowerShell command. It looks through sudo, env, nohup, nice, timeout, xargs, eval, `sh -c`/`bash -c`/`cmd /c`/`powershell -Command`, pipes, `;`,
  `&&`, `||` and command substitutions, and reads the words both as bash and as a Windows path. Such a line is NOT typed: it becomes an ask card
  ({t:'ask'} to his pages; 2 minutes) which only his tap on Run types (the page's buttons are data-human-only and take only trusted clicks; the
  answer comes on his own terminal socket, `{t:'answer', id, yes}`); just before typing, a secret question on screen refuses it ('refused').
- **Nothing typed is logged**: the log says "typed 23 characters and Enter" or "pressed Ctrl+C"; his pages get the same words ({t:'note'}). Every
  answer starts with SSH_PRIVATE_MARK, and the ssh_* calls and answers are blanked in the CRM drive's copy of the chat (conversations.ts), as the
  Browser's and the phone's are. The terminal on the page is data-human-only: the Assistant cannot type there with ui_control.
- **Off switch**: `<state>/agent/ssh/assistant.off` (403 `ssh-off`); his own SSH tab is unchanged. The spoken latch (talk-latch.ts): ssh_read is a
  read; ssh_open, ssh_type and ssh_close are refused while a spoken order holds the chat.
- **The page** (PcSshPanel.tsx): the open sessions to that PC (polled every 5 s); the Assistant's is shown by itself while none is shown (Hide keeps
  it running and does not show it again; End session ends it, `{t:'close'}`); the cards with Run / Don't run; a line saying what the Assistant typed.
- **Through the screen (slice 2)**: while a terminal is shown, ui_screen ends with an SSH part (src/pc-control/ssh-live.ts `sshPart`: the private
  mark first, the PC and its ssh line, how to type and the rules, its last 25 lines read from xterm's buffer) and ref `s1`. ui_control `type` (one
  line; `submit:true` presses Enter) or `key` on s1 sends `{t:'assist', id, text|key, enter}` on the terminal's socket; the agent runs ssh_type's
  own code on that session (scope of the session, who "the Assistant (through his screen)", wait 1.5 s) and answers `{t:'assisted', id, ok, words |
  error}`. A press on s1 or on anything inside the terminal is refused with where to type instead (driver.ts); ui_control calls with ref s1 are
  private rows too (conversations.ts).
- **Who (slice 3, with Agent 9's Settings › Access, F-241)**: SSH is chosen PC by PC. shared/access.ts: 'pc-ssh' is no longer locked and is
  `perPc` (generic: any feature may be): its choices are kept as `pc-ssh@<pcId>` (perPcKey; choiceKey reads a key back; a whole 'pc-ssh' choice or a
  bad PC id opens nothing); `allows(caller, 'pc-ssh', pcId)` is that PC's choice, and without a PC "open on at least one" (what the gate and the menu
  use); `PUT /auth/access {feature, pcId, choice}`, the log line carries the pcId; openTo/features list 'pc-ssh' and each 'pc-ssh@<pcId>' open to
  them. ROUTES let the /pc-ssh routes and the terminal socket through to a person with SSH on any PC; this mount checks the PC itself: opening,
  listing and showing sessions need the person's own signed-in session and SSH open on that PC (403 `not-allowed` otherwise), and the form, the
  status and the Test likewise for a person (the owner and his open app as before). A person's sessions are in their own scope ('person:<id>'):
  they see only theirs, and the owner only his. The tools: a person's own Assistant (the duty orchestrator of their chat) works in that person's
  scope, only on the PCs open to that person, checked at every call. The page: Settings › Access shows SSH with one row per PC (names from PC
  control); PC control shows the SSH tab on a PC only where 'pc-ssh@<thatPc>' is open (workspaceTabs(owner, features, pcId)).
- Tests: `shared/ssh-assist.test.ts` (the questions, every destructive spelling and the everyday commands that are not), `ssh-text.test.ts`,
  `pc-ssh-term.test.ts` (the Assistant's open, read, type, refusal at a secret, the card and his answer, scopes, attach, idle end, the off switch).

## PC control's Dependencies tab (order oc7c9, 14 Nov 2026; pc-deps.ts, pc-deps-read.ts, pc-deps-fixes.ts, shared/pc-deps.ts, src/pc-control/PcDepsPanel.tsx)

Shubham: "If dependencies are the issue, then in PC control introduce a Dependencies tab and list all dependencies required." The owner's tab after
Resources (a phone's tab says "Deps"). READ ONLY: no install button; an install needs his yes.

- **The rows** (`DepRow`: id, group, name, required, installed, where, state ok|outdated|missing|broken|unknown, note, fix, fixRights), by group: Node.js
  (engines, `>=22.22`) and npm (`npm --version` run once with this Node's own npm-cli.js: one that crashes is *broken*, its error line said); the app's
  packages from the app folder's own package.json (an installed build lists only its run-time four; one row per missing or outdated one, after a
  summary row); Claude Code (findClaude, `--version`), Codex CLI (findCodex) and the app's CODEX_HOME (`<state>/agent/codex/home` and its config.toml:
  existence only, the login is never opened); git, Python (>=3.10, only for uvx MCP servers and helpers), Tailscale (installed, and `BackendState`
  Running: else *broken*, fixed by the person's own `tailscale up`), the OpenSSH client (`ssh -V`) and server (pc-ssh-read.ts), Chrome or Edge
  (defaultEngines; Windows: the highest version folder beside the program); the drive: WinFsp (its DLL's own VS_FIXEDFILEINFO, >=2.1) or, on Linux,
  gio, gvfs's WebDAV and FUSE backends and FUSE 3; Windows' voice: Whisper's server and its model (`ggml-<SAD_WHISPER_MODEL|small>.bin` under
  `%LOCALAPPDATA%\shubham-agentic`) and the en-IN and hi-IN voices (the registry's Speech_OneCore tokens, read with `reg query`). The independent
  questions start together (about 1 s here; PowerShell took 4-9 s and is not used).
- **The fix commands**: one table, `pc-deps-fixes.ts` (`DEP_FIXES`: row id → the Windows and the Linux command and what it needs: admin, sudo, none,
  or person), worked out from that PC (its Node folder and version, the app folder, a lock file or not). Agent 6's installer (order o20e2) imports
  this table rather than keeping a copy. The page shows each as text to copy, with what it needs; nothing is run from it.
- **Whisper as a dependency (F-251, Windows x64; Linux waits for its own approval).** Both Whisper rows' fix is the app's own installer for
  that PC, `& node '<app>\agent\scripts\fetch-whisper.ts' --part program|model --model '<model>'` in PowerShell, `<model>` being
  SAD_WHISPER_MODEL or small (agent/whisper-install). Install.ps1 runs it with `--part all` (the same model) as its last step, after the
  app is up (`-NoWhisper` skips it; a failure never fails the install). Update.cmd does not: an
  update restarts the app, and a 497 MB download there would hold it down. Pinned (manifest.ts): whisper.cpp b5454 (1.9.5)
  `whisper-bin-x64.zip` and `ggml-small.bin` at a fixed revision, each by size and SHA-256, and the program's 41 files each by SHA-256
  (payloads.ts; its whisper-server.exe is the Server's own). **Missing only:** it adds what is not there and keeps whatever is (another
  build, a custom or damaged model) as it is, saying so, so a file the speech engine may be using is never touched. Downloads stream into
  its own staging folder `speech-bin\whisper\.install-<id>-*` (public origins only, no credentials; given up after 2 minutes without data
  or 2 hours in all); the archive is read as data (no traversal, nested folder, link or reparse point); the program folder moves into
  place in one rename (Windows never renames a folder over another), the model by an exclusive hard link. One install at a time
  (`.install.lock`: owner id, PID, start time): a lock whose install has ended (PID gone, or reused by a later process) is taken over and
  the staging folders left behind are removed; one it can't read, or whose process may still run, is refused. Ctrl+C stops it cleanly.
  Its result says `appTranscription: not-run`: a checked payload is not a transcription. Tests: `whisper-install/*.test.ts`
  (`wiring.test.ts` reads Install.ps1 and Update.cmd, never runs them), `scripts/fetch-whisper.test.ts`, `speech/paths.test.ts`.
- **Route** `GET /agent-api/pc-deps/pcs/<id>` (`?fresh=1` asks again; a PC's own list is kept a minute): not a scoped mount, so the owner only. The
  Server asks a member on a `pc-deps-v1` stream (`answerOnce`/`exchange` from pc-ports.ts); off, an older build or a wrong answer is said so.
  Checked by the Server and again by the page (`cleanDepsReport`).
- Tests: `shared/pc-deps.test.ts` (versions, the check), `pc-deps-read.test.ts` (the Server today; the Z800 with its broken npm and missing
  postgres; a system Node; Tailscale signed out; the DLL's version; the voices; the fix table covers every row), `pc-deps.test.ts` (kept a minute,
  fresh, a member, off, older build, liar, the route), `src/pc-control/deps-report.test.mjs`, `workspace-tabs.test.mjs`, `src/pages/phone-width.test.mjs`.

## The Setup page's Run button (F-405, 2 Dec 2026, order o2bc5; shared/pc-setup-run.ts, pc-setup-run.ts, src/setup/RunStep.tsx)

Shubham: "make those steps executable ... if I click Run/Execute, then on that machine it should automatically start". A Run button on the Setup steps that need no person.

- **The fixed list** (`RUN_STEPS` in shared/pc-setup-run.ts) is the ONLY thing that ever runs: node, git, claude-code (F-422, 5 Dec 2026: Node, Git and Claude Code are three Setup steps; the old combined node-git-claude stays in the table, named in `LEGACY_RUN_STEPS`, for a page or Server that is not updated yet, and is made of the same three parts), chrome, github-cli, aws-cli, tailscale (Windows, winget; Claude Code also on Linux). A request carries a step id and a
  confirmation token, never a command: the PC that runs a step looks the id up in ITS OWN copy of the table. Every sign-in, the app's own install, the firewall change and anything that
  needs a sudo password stay by hand (`NOT_RUNNABLE` gives the one plain reason shown instead of a button). There is no Start button: the app that shows the page is already started.
- **Where it runs**: on the PC whose agent gets the order. This PC: `/agent-api/pc-setup/pcs/<its id>/...`. Another PC: the Server forwards over the link on a `pc-setup-run-v1` stream
  (one JSON line in of at most 4 KiB, one out; `answerOnce`'s shape with codes, as pc-build); the member accepts only from its own Server (`meta.from.id` = its hub) and only for the owner. An older member
  says so ("update that PC first"); an off one says so; a member's answer is checked again by the Server (`cleanReply`).
- **Routes** (a scoped mount only to get the caller; none for anyone but the owner): `GET /pcs/<id>/steps`, `POST /pcs/<id>/prepare {step}`, `POST /pcs/<id>/run {step, token}`,
  `GET /pcs/<id>/runs/<run>?after=N`, `POST /pcs/<id>/runs/<run>/cancel`. Every one needs `requireCrmHuman` (a chat tool is refused, nobody signed in is refused) and the first owner's own id (SBSKRRT_ID).
- **Two taps**: `prepare` returns the exact commands THIS PC would run (from its own table) and a single-use token (60 s, for that step and that session); `run` needs it.
- **Running**: one run at a time on a PC (409 busy); one PowerShell (`-EncodedCommand`, so nothing is ever parsed by a command line) or `/bin/sh -c` per part, parts one after the other, stop at the first that
  fails; no stdin; a cleaned environment (an allow-list, never the agent's own); 30 minutes at most; Cancel stops the exact process this PC started (no tree kill, never by name or port: an installer that
  winget started may go on). Output stays in memory only (2000 lines or 256 KB, 400 characters a line, escapes and control characters removed, a carriage return redraws the line), polled with `after`.
  Nothing it prints is written to disk or to the log (the log says only who, the step id and how it ended).
- **Windows**: an installer that needs administrator rights makes Windows ask ON THAT PC ("allow this app?"): somebody there must say Yes; the step stays running until then or 30 minutes.
- Tests: `pc-setup-run.test.ts` (a pretend spawner: nothing real ever runs in a test; the list, the command line, the environment, cleaning, prepare, two taps, owner, a run, failure, busy, cancel, cap, the ring,
  the strict checks, the link, the routes), mutants: 35 of 37 killed, the two that live are checks that are repeated on purpose (the route's owner check, which perform repeats; the run's own system check, which prepare
  did first).

## PC control's desktop tab, labelled "XFCE" (order o226e, 16 Nov 2026; the label is his word, order o6461; pc-desktop.ts, shared/pc-desktop.ts, src/pc-control/PcDesktopPanel.tsx)

Shubham: "Now in the code next to screen hav3 xcfe please also the browser link i will see but i think there should be that also". The owner's tab right after Screen: a PC's own Linux desktop (XFCE through noVNC, order o851d on the Z800) inside the page, with "Open in a new tab" beside it (until 6 Dec 2026, see "Expand" below). Screen (RustDesk) is unchanged. These are Lead's and the Assistant's reading, not his words: its own tab, shown only where the desktop answers, and its own Settings › Access row `pc-desktop`, locked like Screen.

- **The check** (`pc-desktop.ts`, read only):
  - At most two bounded GETs of noVNC's page on that PC: https by its tailnet name on 6443 (tailscale serve there) first, then plain http by its tailnet address on 6080.
  - Limits: 2.5 s each, redirects not followed, at most 64 KB read. The page must say "noVNC".
  - The name and address are the ones that PC's own agent reports in its ports report (this PC's own, or a member's through `pcPorts.get`). So it never names another host: only `*.ts.net` names and 100.64/10 addresses.
  - Kept a minute; `?fresh=1` looks again. No password, no write.
- **Route** `GET /agent-api/pc-desktop/pcs/<id>[?fresh=1]`:
  - Not a scoped mount, and no Access route opens it, so the owner only.
  - Another PC's desktop comes only from the Server: a member answers 409 for any PC but itself. An id that is none of the Server's PCs is 404. Any other method or question is 400.
- **The page** (`usePcDesktop`, `PcDesktopPanel`):
  - It asks only for a viewer who may have the tab, and again every minute while the page is visible.
  - Connect first, then the frame: sandbox `allow-scripts allow-same-origin allow-forms allow-pointer-lock`, permissions `clipboard-write; fullscreen`, no referrer. Both lists are constants in shared/pc-desktop.ts, pinned exactly by a test.
  - No clipboard-read (Lead): it would let a page served by one PC read the clipboard of the PC you sit at. Paste goes through noVNC's own panel.
  - Never the app's own origin (Lead's guard, `sameOriginAsPage`). allow-same-origin is safe only while the desktop is another origin, so a url on the page's own origin, or one that does not parse, is not framed, and the tab says why.
  - An https page cannot frame a plain-http desktop. There the tab says so in one sentence and offers the link.
  - If noVNC asks for a VNC password (the Z800's desktop has had none since 6 Dec 2026 16:04), it is typed into noVNC's own box: never stored, logged or put in a link. noVNC takes `?password=`, and the app never sets it. The start screen says so with an "if" (`DESKTOP_START_WORDS`).
  - **Expand** (Shubham, 6 Dec 2026 16:12: "and instead of open in new tba give a page expand option liek for other pc constorl for windows"):
    - Connected, the toolbar is [Expand] [Disconnect]. Expand is the app's own full view of the SAME frame, as the Windows Screen tab has (order oa5ab, Remote.tsx): the whole window over the app's bars and the chat (fixed, z-48, safe areas kept).
    - CSS only: the iframe is never moved or re-created (a portal would reload noVNC and drop the connection). A query container does not hold a fixed box in (forced test, Chrome 158: container-type inline-size on every ancestor still left the expanded desktop the whole window; `contain: layout` or a transform would), so nothing is needed from PcWorkspace's `@container` section for that. What it does need: its layout is held while the desktop is expanded (`heldLayout`), or a window turned round across the width line would put the frame in the other layout's place and drop the connection.
    - The way back never depends on the frame (inside it every key, Tab and Escape included, is noVNC's): a floating Collapse button (44 px), Escape while the focus is outside the frame, and the browser's Back (its own history entry, mark `__sadDesktopFull`). The focus goes to Collapse on opening and to Expand on closing.
    - The new-tab link stays only where the frame is not allowed (with the reason) and, small, on the start screen. `src/pc-control/use-desktop-expand.ts`, tests `desktop-expand.test.mjs`.
- **The Z800 today** (Agent 6, 16 Nov):
  - https on its tailnet name, port 6443 (`tailscale serve --https=6443 http://127.0.0.1:50080`).
  - websockify listens on 127.0.0.1:50080, above the Ports cap of 49151, so Share all never shares it a second time. The cap is held by `ports/index.test.ts` test 3.
  - 6080 is gone there.
- **Tests:**
  - `pc-desktop.test.ts` (fake fetch): https first; the http fallback; not noVNC; only that PC's own name and address are asked; one look a minute and `?fresh=1`; the refusals, and a member answering only for itself.
  - Also `src/pc-control/pc-desktop.test.mjs`, `workspace-tabs.test.mjs`, `workspace-layout.test.mjs`, `shared/access.test.ts` and `src/auth/access-wiring.test.mjs`.

## F-118: who is using the app (auth/, agentic/access.ts, shared/auth.ts)

Each person signs in IN THE PAGE (per browser) with their own CRM account; every chat belongs to one person; the owner can
share a chat as "can view" or "can type"; sbskrrt (the CRM id in `auth.json` `admins`, default Shubham's) sees all and alone uses
the PC's own pages. The contract (routes, errors, types, `chatRights`, `scopeFloors`) is `shared/auth.ts`; it is enforced in the
agent, on HTTP, on every WebSocket and in the chats' tools, never only hidden in the page.

- **Sign-in** (`auth/index.ts`): `POST /auth/sign-in {username, password}` goes to the CRM once (`claude/crm.ts` signIn, the F-007
  pattern); the CRM's cookie is used for who-am-I and the member list (a CRM `client` account may not sign in) and dropped. The agent
  issues its own cookie `sad_session` (httpOnly, SameSite=Strict, Secure over https): 256 random bits; only their sha-256 is kept in
  `<state>/agent/auth.json` (mode 0600). The cookie's NAME is `sad_session` unless `SAD_AUTH_COOKIE` names another (3 to 40 letters,
  digits or underscores; anything else is ignored with one warning and the default is used; `auth/cookie-name.ts`): cookies belong to a
  host name, not a port, so the Dev copy beside the live app (same host, another port) is started with a name of its own and the two stop
  signing each other out. That one name is used for what is read from a request (HTTP and WebSockets), for the sign-in's Set-Cookie and
  for the one that ends a session; a cookie with the other name is never this agent's session. A session ends 7 days after it began or 12 h after it was last used (sign-out and
  "sign out everywhere" end it at once; open sockets get `{t:'auth', ended}` and close with 4401). Five wrong tries a minute per
  username, thirty for the whole app (429 `slow-down`). Nothing secret is logged: deny lines carry the username, the id's first 8
  characters, the route and the chat id's first 8.
  F-314 (Shubham: "sometimes when people log in to the application ... their CRM is not automatically logged in"): a person's own CRM session (the
  viewer transport the CRM proxy, saved views and the Drive use) was kept in memory only, so after a restart (an Update) they were still signed in to
  the app (7 days) but the CRM said "sign in again". It is now ALSO kept in the session's row in `auth.json` SEALED under their own app cookie:
  AES-256-GCM, key = HKDF-SHA256 of the cookie's token (which only their browser holds; the file keeps its sha-256), the row's hash bound in as
  associated data, a fresh 96-bit iv. The next request after a restart unseals it with the cookie it brings. The file alone opens nothing. It goes
  with the row (sign-out, revoke, 7 days, 12 h idle), when the CRM turns the session down (`forgetViewerCrm`) and after the CRM's own 7 days; a blob
  that does not open, is another person's, or is past those days is taken out of the file. `SAD_AUTH_CRM_KEEP=off` is the way before (memory only;
  what an earlier run sealed is scrubbed at start); `on` keeps it; with neither, `CRM_KEEP_DEFAULT` decides. The first owner's CRM login for this PC
  (F-342, `crm-session.json`) is a different thing and unchanged. In plain words: a sealed CRM bearer now sits on disk for up to 7 days, and opening it
  needs both the file and the person's own cookie, so the file alone is not enough. The GCM tag is always 16 bytes: it is stated when sealing and
  unsealing, and a tag that does not decode to exactly 16 bytes opens nothing (the blob is removed).
- **Where it sits**: the token (`x-sad-token`, added by the page server) stays the machine boundary; the cookie is the person boundary
  on top. `api.ts` resolves the cookie after the token check (`callerOf`), gates every route and WebSocket (`gate`: 401 `sign-in` when
  this request has to be signed in, 403 `admin-only` for the core routes and every mount that is not `scoped`), and gives the caller to
  the agentic mount, which decides by person (`MountRequest.caller`, `wsAllow`, `raw(req, res, caller)`). `ownAuth` paths (a chat's own
  key) and the phone's device-key paths are not gated by sign-in; the phone is exempt while `phoneExempt` (default true).
- **How strict** (`auth.require`, saved in `auth.json`): `off` (as before: an unsigned browser is the open app, trusted; a signed-in one
  is scoped), `remote` (a request that came over the tailnet must sign in; this PC's own browser stays open), `all` (everyone).
  "Came over the tailnet" = the header `x-sad-via: tailnet`, which only the Ports gate (it strips any client copy first) and the page
  server (`auth/via.ts`: a connection from a non-loopback address, such as the F-028 listener's) may set; the page server keeps the
  gate's exact value from loopback and drops every other claim. Raising the level is a TRIAL: only a signed-in sbskrrt can, it
  applies at once and reverts after 120 s unless that SAME session calls `POST /auth/settings/confirm`; lowering is immediate.
  Break-glass: the file `<state>/agent/auth-off`, or `SAD_AUTH=off`, forces `off` (read each second; the saved level is untouched).
  Ships as `off`: nothing changes for anyone until sbskrrt raises it.
- **Ownership** (`agentic/floors.ts`): `FloorAgent.owner`, `sharedWith`, `Floor.createdBy`, kept by the hub, never taken from a page
  (`patch` puts the old ones back; an agent the chart adds is the editor's). At start every floor and chat without an owner becomes
  sbskrrt's (idempotent, logged by count). What the open app makes is sbskrrt's; a chat's tools act as its owner; a member passes its
  page's person to the hub (`by`) and the hub decides as for a page of its own.
- **Rights** (`agentic/access.ts`): owner = everything; shared `type` = read and type into a RUNNING chat; `view` = read; sbskrrt =
  everything. An administrator (the first owner, or a second one in owners.json) who is named in a chat's share list sees that chat under
  Shared AND All, with owner powers (`chatRights` gives `{access:'shared', can:'owner'}`: only the label changes); a chat that does not
  name him stays `all`. It holds for the first owner too when someone else's chat names him. Start, stop, restart, move, rename, tune and share are the owner's or sbskrrt's; a floor is changed by its maker (or
  sbskrrt), deleted only by someone who owns every chat on it. `POLICY` lists every route of the agentic table with its rule; a route
  not listed is for sbskrrt only, and `access.test.ts` holds POLICY and the table equal. Lists, `/events`, previews, runs, transcripts
  and the live states are filtered per connection; floors with nothing visible are hidden; a share taken back closes the sharee's open
  terminal and chat sockets (4403) and a downgrade to view stops their typing at once. A socket whose session is no chat's any more (its
  agent taken off, its floor deleted, its session replaced or cleared) is closed the same way unless its holder is an administrator
  (sbskrrt): the handshake's own rule, judged again at every floors change (G2). So what such a chat still writes, if it runs on (a stop
  on another PC that failed), reaches nobody else.
- **Tools**: `app_chats`, `list_chats` and `floor_roster` list only what the chat's owner may see; reading, typing, stopping, opening and
  setting effort on another chat need the matching right; `agent_hire` makes the hire the owner's; the task list, the phone, the screen,
  WhatsApp, the watchdog and the app's memory are for sbskrrt's chats only.
- **Tests**: `shared/auth.test.ts`, `auth/index.test.ts` (sessions, throttle, trial, break-glass, who may change the level),
  `auth/via.test.ts`, `api-auth.test.ts` (the gate over HTTP and WebSockets), `agentic/access.test.ts` and `access-hub.test.ts`.

## F-122: codes to add a device for a signed-in sbskrrt (agentic/index.ts ownerCodeBy, agentic/voice.ts, auth/index.ts)

Three agent routes hand out a one-time code. Two follow the approval-device rule and now ALSO the owner's session:
- `POST /agentic/approvals/devices/code` ("Show a code to add a device", Settings › Security › Approval device): the first device needs nothing; after that a registered approval device's signature, or (F-122) a browser signed in as sbskrrt.
- `POST /voice/pair-code` ("Show a pairing code", Settings › Devices › Pair Chris): a registered device's signature, or (F-122) a browser signed in as sbskrrt, even when no approval device is registered yet.
- `POST /pairing/start` (Add a PC on the hub, core route) has NO device rule: it is the page token only (and, since F-118, the owner's pages), and the new PC still has to be approved on the hub. Unchanged. `approvals/devices/recover/finish` gives a code after a Windows administrator prompt on the PC itself: its own rule, unchanged. WhatsApp's `pairCode` is a code WhatsApp makes for its own linking, not a device code.

The rule: a request that carries a signature is checked as a signature, exactly as before. Without one, a caller whose session is sbskrrt's (`caller.person.canSeeAll`) is given the code, unless Settings turned it off (`auth.json` `ownerCodes`, default true; `PUT /auth/settings {ownerCodes}`, signed-in sbskrrt only, logged). "Unsigned, acting as sbskrrt" at sign-in level off does NOT count: only a real session does, since every tailnet device can open the Server's page. Anyone else is refused as before (non-owner people: 403 admin-only). Every code given is logged in the approvals log with who and where ("sbskrrt (019d2ff6) signed in, over the tailnet as <login>, the app (<browser>)" or `device "<name>"`), never the code. `AuthStatus.mayShowCode` tells the page, per browser, whether to show the buttons for the new way. Tests: `agentic/owner-codes.test.ts`, `auth/index.test.ts`, `shared/auth.test.ts`.

## F-118 gap closed: the PC itself is not a browser (agent/auth/types.ts isPageRequest, api.ts callerOf, ui-server.ts)

Found live on 5 Nov at 21:26, when sign-in was raised to Everyone: the Server's own tool (build-api.mjs: the machine token from the api-token file, a plain fetch from 127.0.0.1) was refused with 401 sign-in on /build/info. A request with the machine token and NONE of the page markers is the PC itself: `Caller.machine`. It is not bound by the sign-in level on any route or socket, and acts as the owner of the app (`isAdmin` true, what it makes is sbskrrt's); it holds no person's session, so it still cannot change the sign-in level (a signed-in sbskrrt's to do) and `/auth/me` answers 401 for it.
The page markers, any one of which makes a request a page: the page server's `x-sad-page` (set on EVERY request ui-server.ts forwards, a client's own copy overwritten, so an old browser that sends no fetch metadata still counts), an Origin, `sec-fetch-site` or `sec-fetch-dest` (what a browser always sends; NOT `sec-fetch-mode`, which Node's own fetch also sends), and `x-sad-via` with any value (the Ports gate and the page server). A forged marker only ever makes a program a page, never the other way. F-119's `mayPublish` uses the same test. The chats' own key paths (`/agentic/mcp/call`, `/mcp/recall`) and the phone's device-key paths are not gated by sign-in at all and are unchanged. Tests: `api-auth.test.ts` (the machine, every marker, sockets, the level raised under it), `agentic/machine-caller.test.ts` (build routes, agentic routes, a chat's MCP call at level Everyone), `auth/via.test.ts` (x-sad-page).

## F-124: "Sign-in is enough (no approval device)" (auth/index.ts, agentic/index.ts humanProof, whatsapp/index.ts)

One setting, `signInEnough` in `auth.json` (default ON; F-122's `ownerCodes` is the same switch under its old name: both are shown and both are accepted by `PUT /auth/settings`, an old file that said `ownerCodes: false` stays off). Only a signed-in sbskrrt changes it (401 unsigned, 403 admin-only others, logged). While it is on, EVERY place that asks for a registered approval device's signature also accepts a browser signed in as sbskrrt (a real F-118 session: `caller.person.canSeeAll`); `AuthStatus.mayApprove` (and `mayShowCode`, the same value) tells the page. An unsigned page never counts, at any level (the open app acting as sbskrrt included); other people never; a request that carries a `sig` is always checked as a signature, even from sbskrrt. Off = exactly the approval-device rule. Registered devices work either way. Every action done this way is logged with the person ("sbskrrt (019d2ff6) signed in, on this PC / over the tailnet as <login>") and the browser, never a secret.
The places that check a device signature (all `humanOnly`: a chat's key never reaches them), all through `humanProof(kind, fields, sig, request)` except the two marked:
- `POST /agentic/approvals/answer` (kind `answer`): a tap on a prompt. `POST /agentic/approvals/cancel` (`cancel`): Esc on a prompt.
- **F-294 (his order o8c55, "and give button ignroe pleae"): Ignore.** `POST /agentic/approvals/ignore {sessionId, id}`, `POST /agentic/approvals/restore {sessionId, id}` and `GET /agentic/approvals/ignored`: Cancel's proof (`humanOnly` = `requireCrmHuman`: a chat's key 403, the open app 401; then the owner, or a decision-maker of that chat's floor NOW), but they type NOTHING: Ignore hides one card (this exact prompt id of this chat) from the signed-in person only, and the agent that asked keeps waiting (Cancel, or an answer, are what end that). Per person, kept by the app (`agentic/approval-ignores.ts`, in memory: a prompt's id carries this run's epoch, so an Update brings ignored cards back once). A prompt's id differing (a NEW question of the same chat) is a new card; a chat that has been away from its question for 3 s (answered, ended) lets its records go (a sweep each second, and on every list). The record (kinds `ignore` / `restore` in approvals.jsonl: the person, role, floor, chat, prompt id, a fixed sentence; NEVER the prompt's text, size or a count of it) is written FIRST: when it cannot be written nothing is hidden or restored (503) and he is told; ignoring what is already ignored adds no line. `GET /approvals` keeps them out of `items` and lists them apart (`ignored`, only when there are some); the badge reads `GET /approvals/ignored` (ids only, only prompts still current). Left as they are, by Lead's ruling: the heartbeat line, Quick's snapshot and the Assistant's approvals_waiting still count an ignored prompt. Tests: `agentic/approval-ignore.test.ts` (by effect, real HTTP), `agentic/approval-ignores.test.ts`, rows in `approvals-owner-only.test.ts`, `fast-assistant.test.ts`, `crm-login-approvals.test.ts` and `shared/access.test.ts`; the page's part: `src/approvals/ignore-wiring.test.mjs`.
- `POST /agentic/send-as-me` (`send`): his words into a chat (the Assistant's prepared cards go through it).
- `POST /agentic/approvals/devices/code` (`code`): the code to add a device. `POST /agentic/approvals/devices/remove` (`remove`). `POST /agentic/approvals/devices/unsigned` (`unsigned`): the old no-signature way on or off.
- `POST /voice/pair-code` (`pair`; its own check in the voice wiring, the same rule): the pairing code for the phone.
- `POST /agentic/auto-update` ON (`autoupdate`; its own check, never the unsigned old way): off needs nothing, as before.
- `POST /whatsapp/send` (`wa-send`): a WhatsApp message; the request now travels with the proof (`o.human(kind, fields, sig, request)`).
No WebSocket checks a device signature. `POST /agentic/approvals/devices/register` uses a one-time code, not a signature, and the Windows-administrator recovery its own prompt: both unchanged. Tests: `agentic/sign-in-enough.test.ts` (each place; unsigned and other people refused; a registered device both ways; a wrong signature from sbskrrt refused; switch off = the old rule; the two names), `agentic/owner-codes.test.ts`, `whatsapp/index.test.ts`.

## F-127: new chats on a PC while the Server is down (agentic/index.ts, offline.ts, floors.ts adopt)

A member PC whose hub (the Server) can't be reached used to refuse every floor change and chat start (503). Now, with the per-PC setting on (default ON, `<state>/agent/agentic/offline.json`; `GET/PUT /agentic/offline-chats {on}`, a signed-in sbskrrt changes it, logged), it makes and runs NEW floors and chats itself:
- **When**: the Server has been out of reach for 20 s (`offlineAfterMs`; the stream's loss starts the clock, a blip of the link does not count). `team.offline` {on, active, since, hubName} says so. Before that, and with the setting off, the old 503 (code `hub-offline`, now with what will change).
- **How**: a member keeps a second floor store, `floors-local.json` (the same `createFloorStore`); the `floors` every handler uses is a facade: a member's is the local store (it keeps no copy of the Server's floors in a store: that is the replica), the hub's and a PC alone's is as before. `allFloors()` on a member = the Server's floors (read-only here) + the local ones not yet joined, flagged `local: true`. `route()` runs a route here (`runsHere`) when it is a route of a local floor, or `POST /floors` while offline; the Server's floors stay read-only (503 `hub-offline`). A chat on a local floor starts through the usual `startHere` with no lease, on THIS PC's own Claude sign-in (`o.token`); without one, `409 no-claude` before anything is made. Its tools (`callTool`) run here for a local SESSION (a Server session's go to the Server, decided per call); task list, phone, WhatsApp, screen, the watchdog and the memory layer say "needs the Server" (503 `hub-offline`).
- **Owners** (F-118): a local floor and its chats are the signed-in person's (`createdBy`, `owner`), so scoping and sharing work from the stored fields; every chat on a PC runs on that PC's single Claude sign-in, which the page says.
- **Joining** (`adoptLocal` on the member, `adoptFloors` on the hub, the new link op `adopt`): when the Server can be reached again (and every 30 s after a failure) the member sends ALL its local floors whole (ids, owners, shares, chats, memory notes, which chats run here, the marks of their conversations). The hub keeps the same ids, makes the member the chats' home, holds the running ones for it, catches every conversation up (the F-021 mirror's pull) and answers its copies' marks. A floor it already has by id is a no-op; a name that is taken becomes "<name> (<PC name>)" (numbered if that is taken). The member checks that the Server's list shows each floor with the same agents, chats and owners, that every stopped chat's conversation is equal (size and tail), moves a running chat's stream on from the Server's copy, and only THEN drops the local floors: the old file is kept as `floors-local.adopted-<time>.json`. Any failure leaves everything as it was and is tried again; an older Server that doesn't know `adopt` is said so ("update it"). Status: `adopt` {state, floors, joined, sessions, why} on `GET /offline-chats` and as the event `{t:'adopt'}`.
- **Not in v1**: starting an EXISTING Server agent's chat offline (a partition does not mean the Server is idle: two writers would fork a conversation); "keep on this PC only"; the Server's tasks, approvals page, memory layer, Assistant and WhatsApp (they say they need the Server).
- Tests: `agentic/offline-chats.test.ts` (offline making and running, the debounce, the tools, no Claude sign-in, the setting, joining with a running chat, a name clash, an older Server, a failed copy retried, two people on one PC) and the `adopt` unit tests there; `team.test.ts` updated for `team.offline`.

F-128 (goals reorder, Move to today): no agent change. The CRM proxy has always forwarded changes with the PC's session and the CSRF pair; `agentic/crmproxy-goals.test.ts` pins `PUT /v1/org/goals/my-order` and `POST /v1/org/bucket/today/{reorder,add,remove}`: sbskrrt and the PC itself get through, another person is 403, a page nobody signed in on at level Everyone is 401.

## F-134: Codex as a second engine for agents' chats

Shubham's rule: it works exactly like Claude's. The PC is signed in with the person's CRM login (F-007); the agent asks the CRM for THAT PERSON'S Codex login with that session, so there is no Codex sign-in on any PC and no key or password typed into the app. The only one-time sign-in is the CRM super admin's ChatGPT login, when a subscription is added to the CRM. A login Codex refreshed goes back to the CRM with the same session. The contract (CRM routes, agent types) is `shared/codex.ts` and the CRM side is sam-crm-be `controller/codexSubscriptionsController.js`.

- **Engine per agent.** `FloorAgent.engine` ('' follows Settings › Chats, which is Claude unless changed; 'claude'; 'codex'), `codexModel` (free text), `codexEffort` (low|medium|high|xhigh), and `codexThread` (the agent's own: Codex chooses the id of its conversation, so it is learnt from the rollout file and kept; a page can neither set nor clear it). `ChatDefaults` has the same three. Changing the engine of an agent that has a chat is a 409 `engine-change-new-conversation` with the sentence for the page until the body carries `confirmNewConversation: true`; then the old binding is let go (the old transcript stays on disk). "Default" is judged by the engine that really runs.
- **The login's life on this PC** (`codex/index.ts`): fetched before the first Codex chat and written to `<state>/agent/codex/home/auth.json` with a sidecar `fetched.json` (revision and hash, no secret; the sidecar is written first); watched while Codex chats run (every 20 s); a file Codex REWROTE (a refresh rotates the refresh token, so it is the only copy of the new login) is put back to the CRM at once (`PUT mine/credential`, a compare-and-swap on the revision). It is deleted only after the last Codex chat ends AND the CRM has it (or the file is unchanged, or the CRM can never take it and its own copy has been fetched to replace it). If the CRM is unreachable, busy, braking, or the session ended, the file stays, owner-only, and is tried again every 3 minutes, at the hourly check, and at every start (`sweep`). A 409 (someone wrote newer) fetches the CRM's copy and restarts the running Codex chats on it. A changed file waiting means a new chat starts on THAT file (the newest login there is), never on an older CRM copy. Logs and `GET /codex/status` carry names, codes and revision numbers only.
- **The Codex home** (`codex/home.ts`): one per PC. `config.toml` (login in a file, approval_policy never, sandbox_mode danger-full-access = "No prompts, full access", no update banner), a fixed `AGENTS.md`, and one profile per chat (`chat-<id>.config.toml`: the brief as `developer_instructions` behind a `[sad-chat <id>]` marker, model, model_reasoning_effort, the MCP servers; the chat's own key is only NAMED, `env_vars = ["SAD_AGENTIC_KEY","SAD_AGENTIC_URL"]`, and comes through the terminal's environment). Started as `codex -p <profile> --no-alt-screen [resume <thread>]`. The person's own OPENAI_API_KEY / CODEX_* never reach the chat; the Claude token never reaches a Codex chat.
- **The conversation** (`codex/rollout.ts`): `<home>/sessions/YYYY/MM/DD/rollout-<time>-<uuid>.jsonl`. The chat view reads it through a row format (`chatview.ts` `RowFormat`; Claude's is the default and unchanged); a new chat's id is found by the marker in the first lines. Every place that looks for a chat's file goes through one `findTranscript` that answers the rollout for a Codex chat. Codex conversations stay on the PC that started them for now (opening one elsewhere is a 409 `codex-conversation-elsewhere`, never a silent new conversation).
- **The screen and the sender** (`codex/screen.ts`, `codex/sender.ts`, `chats.ts`): Codex's TUI is read for working ("Working (7s • esc to interrupt)"), idle ("? for shortcuts"), a draft in the box, a menu (a numbered option under the cursor, a menu footer) and background terminals. A message is a bracketed paste, a 2 s wait, Enter, then a look: still in the box = Enter again (3 at most); never an Enter into a menu. Paste-then-quick-Enter was flaky on Codex 0.163.0 (one in four), typing then waiting worked every time.
- **Characters the Windows console loses, and a message that does not go in** (oeee2, 14 Nov; `codex/console-keys.ts`, `codex/sender.ts`, `chats.ts`): Codex reads its keys from the Windows console, which turns a character that is not on the keyboard and is not a letter (the arrow every order of the Assistant starts with, dashes, ellipses, curly quotes, ₹...) into an Alt+numpad release Codex ignores, so the box never matched the paste, no Enter was pressed and the text stayed there, blocking the chat (Lead's Codex record: five of five stuck messages arrived later with exactly their arrows missing). So a native Codex chat's message goes in by its console's way: `'win32-input'` when a console on this PC asked for win32 input mode (`ESC [ ? 9001 h`, the first thing it prints; learnt per PC, so a chat taken over with a trimmed replay is covered): each character past plain ASCII is a key press of its own (`ESC [ 0;0;<unit>;1;0;1 _`, the press only), outside the paste brackets; `'ascii'` on a Windows console that never asked: plain stand-ins ("->" for the arrow); elsewhere the text as it is. A message that still does not go in is **taken back out** (Backspace only; never Esc or Ctrl+C; never at a menu, after someone typed, for words he typed himself, or after a changed box following an Enter): when the box holds something other than the message for three looks in a row (about 6 s, inside the caller's 18 s window), at the end of the budget, or when three Enters left it in the box. A box that then reads empty ends the send `blocked` with the reason `withdrawn` (words: nothing was submitted, safe to send again); one that does not stays `unconfirmed` as before. A page's focus report and xterm's own answers (`shared/terminal-automatic.ts`, the page's rule) no longer count as typing: they never cancel a send in flight. Tests: `codex/console-keys.test.ts`, `codex/sender-withdraw.test.ts`, `agentic/codex-console.test.ts`, `agentic/chat-delivery-safe-refusal.test.ts`.
- **Routes** (`/agent-api/agentic`): `GET /codex/status` (SIGNED; `CodexStatus`: enabled, installed, version, state, hint, assigned {name, kind, revision}, lastFetchedAt, lastWrittenBackAt, waitingToWriteBack), `POST /codex/refresh` (OWNER), `GET|PUT /codex/settings` (read SIGNED, write OWNER: `{enabled}`; ships OFF), `POST …/tune` with `codexModel`/`codexEffort` (kept for the next start). A Codex chat that can't start answers a 409/503 with `code` = turned-off, not-installed, no-subscription, disabled, sign-in-needed, crm-offline or error and a plain sentence.
- **Not in this step**: the Codex CLI is found (SAD_CODEX_BIN, PATH, ~/.local/bin) but not installed by the app; the usage and limits of a Codex chat (the rollout's `token_count.rate_limits` is the source), failover between Codex subscriptions, the memory hook, the page.
- Tests: `codex/{home,index,rollout,sender,crm}.test.ts` (the login's durability: a crash after a refresh, the CRM offline at the end, a 409, a mismatched account, an unchanged file; the rollout reader; the screen and sender; the CRM client against a recording stand-in), `agentic/chats-codex.test.ts`, `agentic/codex-chats.test.ts` (an agent that runs Codex, end to end with fakes), `agentic/floors-engine.test.ts`.


### F-138: the CRM's credentials come in two kinds, for Claude and for Codex

- **Claude** (`claude/crm.ts`, `claude/index.ts`): the credential request sends `x-credential-kinds: subscription,api_key` (without it a CRM answers 409 `KIND_UNSUPPORTED` for an API key, so an old app is never handed one it cannot use). A `subscription` is a setup token in `CLAUDE_CODE_OAUTH_TOKEN`, exactly as F-007; an `api_key` is an Anthropic key in `ANTHROPIC_API_KEY`. Each secret must have its own shape. **Exactly one of the two variables is ever set**: the app removes the other one only if it put it there itself (never a person's own value), after the new one is in; chats and the librarian (`credentialEnv()`, `ChatPoolOptions.credential`) get exactly one and an inherited `ANTHROPIC_API_KEY` (which would silently win) is taken out. An API key has no weekly limit: it is never a switch target (`buildChoices`), the app never switches a person off one by itself (`autoRefusal`), and a manual switch by the super admin from a key to a subscription is a plain "use this one". A `claude-subscription.json` without `kind`/`var` is a subscription in `CLAUDE_CODE_OAUTH_TOKEN`.
- **Codex** (`codex/crm.ts`, `codex/index.ts`): the answer is a ChatGPT login (`authJson`, a file, refreshed and put back as in F-134) or an OpenAI API key (`apiKey`, `sk-…`, not `sk-ant-`). A key is **memory only**: no `auth.json`, no sidecar, never written back (the CRM answers 400 `NO_WRITEBACK`), given to each Codex chat as `CODEX_API_KEY` (`credentialEnv()`, `ChatPoolOptions.codexCredential`; the person's own `OPENAI_API_KEY`/`CODEX_API_KEY` and any Claude variable are dropped). A different key, or a change of kind, restarts the Codex chats that hold the old credential (their conversation resumes); a newer revision of the same key does not. A login file of the earlier kind is taken out when the person is moved onto a key (a refresh Codex made meanwhile cannot go back to a subscription that is a key now; that is logged, without the text).
- **How an API key reaches the interactive Codex (checked on Codex 0.163.0, 7 Nov 2026, P1d).** The TUI does NOT read `CODEX_API_KEY` or `OPENAI_API_KEY` (`codex exec` does): with no `auth.json` it shows its sign-in menu whatever the environment holds. So an API-key chat's profile (`chat-<id>.config.toml`, `profileToml` with `keyVar`) names a model provider that reads the key from the environment: `model_provider = "sad-api-key"` and `[model_providers.sad-api-key]` with `name = "OpenAI"`, `base_url = "https://api.openai.com/v1"`, `env_key = "CODEX_API_KEY"`, `wire_api = "responses"`. The key stays in the chat's environment: **in no file and in no log** (no `auth.json` for a key; the profile only names the variable). Seen with `codex -p <profile>` and a FAKE key: no sign-in menu, the request goes to api.openai.com and comes back "401 Incorrect API key". A ChatGPT login's profile has no provider (the login is `auth.json`, as before). Rejected: writing `auth.json {auth_mode: apikey}` (the key would be on disk) and hiding the key kind for Codex chats.
- **REAL API KEY UNTESTED.** Only a fake key has been used. Not yet seen with a real key: the default model on the API (the ChatGPT default, "GPT-6.1-Sol", may not exist there; `codexModel` can name one), usage, the answer. It gets its first real run when a Codex API key is added in the CRM; until then treat an API-key Codex chat as unproven.
- **A running Codex keeps its login in memory** (P1d): it does not re-read `auth.json` while it runs, so a login changed on disk meanwhile is not used until the chat is started again. That is how it is meant to work here: each start places the CRM's copy first (the refresh was seen on a start with an expired login: Codex refreshed by itself, the refresh token rotated, and the new login went back to the CRM at revision 2).
- **Open (P3 polish): the "code mode" `exec` label.** The default model "GPT-6.1-Sol" calls an MCP tool from inside one `exec` custom tool call (JavaScript calling `tools[...]`), so the chat view shows the row as `exec` with the code as its detail, not the tool's name (`floor_roster`). It works; labelling such a row with the tool it calls is later.
- Tests: `claude/kinds.test.ts`, `agentic/chats-credential.test.ts`, `codex/apikey.test.ts`, `codex/home.test.ts` and `agentic/codex-chats.test.ts` (the API-key profile; the key in no file and no log); `test/fake-crm.ts` and `codex/fake.ts` hand out both kinds. `test/codex-real.ts` is the manual run with a real Codex (P1d, 8 steps passed with a real ChatGPT login).

## F-142: switch conversations between Claude and Codex

`codex/from-claude.ts` exports pure `fromClaude(lines, { id, cwd, timestamp, cliVersion? })` and `writeClaudeRollout(lines, home, cwd, now?)`. The writer generates a new UUID and exclusively creates `<home>/sessions/YYYY/MM/DD/rollout-<local time>-<uuid>.jsonl`, returning `{ id, file }`. `codex/to-claude.ts` exports pure `toClaude(lines, { sessionId, cwd, timestamp, version? })` and `writeCodexAsClaude(lines, projectsDir, cwd, now?)`. Its writer exclusively creates `<projectsDir>/<encodeProjectPath(cwd)>/<fresh sessionId>.jsonl`, with user/assistant message roles, a UUID/parentUuid chain and the session's cwd, timestamp and CLI version. Neither writer reads authentication or configuration; neither changes the source.

`codex/switch-conversation.ts` exposes `switchConversation({ to, file, cwd, codexHome?, projectsDir? })` and the CLI:

```
node agent/codex/switch-conversation.ts --to codex|claude <file>
```

Run from the intended conversation working directory. `CODEX_HOME` selects the Codex destination (default `~/.codex`); `CLAUDE_CONFIG_DIR` selects the Claude config directory (default `~/.claude`, with sessions under `projects`). The CLI prints `{ id, file }`. The earlier one-way CLI remains: `node agent/codex/convert-claude.ts <claude.jsonl> <codex-home>`. Empty/unrecognized histories are conversion failures in the switcher, not successful empty imports.

**Engine changes.** `shared/codex.ts` keeps the existing 409 code and changes its message to say the conversation carries over, the original stays saved, and conversion failure starts a new conversation. The existing `confirmNewConversation` request field remains compatible. `agentic/floors.ts` validates the entire chart before calling the server's carry-over hook. `agentic/index.ts` resolves the old engine's actual transcript, converts it, and binds a fresh app session plus `codexThread` for Codex, or the new Claude `sessionId` for Claude. The next open resumes it. A replaced running chat is stopped. Missing/invalid transcripts, unavailable destination homes and conversations on another PC fall back to the existing empty binding, with a warning explaining why. There is no remote conversion protocol yet. The original file remains readable and untouched.

**Mapping and limits.** Imports preserve user/assistant text and paired tool calls/results. Claude queued prompts are included; Codex custom/function calls become Claude tool_use/tool_result blocks, and Claude tools become Codex custom calls/outputs. Missing tool answers receive a placeholder; orphan outputs become text. Claude images get an omission marker. Thinking, developer instructions, account metadata, sidechains, unknown blocks and malformed lines are skipped. Codex task boundaries are emitted when importing Claude. Lines over 8 MiB are skipped; text/output bodies are capped at 32,000 characters, nested values at 30 levels and arrays at 1,000 entries. Credential-named object fields are removed recursively (including serialized JSON); recognizable inline key/token assignments and bearer/API-key forms are redacted. Arbitrary secrets embedded in ordinary prose cannot be identified reliably. File-based switching streams bounded lines. Claude imports scan for the final main-session system/compact_boundary first, then stream only that context; the pure converter also handles multiple boundaries in an iterable. The following isCompactSummary user message is preserved even when isMeta is true. A 400 KiB serialized rollout budget retains the summary and newest whole turns, with an omission note when turns are dropped; exceptionally large summaries are explicitly shortened. Tool pairs are evicted together with their turn. No whole transcript read or source mutation is involved.

**A chat with no conversation (oc66d, 14 Nov 2026).** The PC that holds the conversation (`switchSourceState`; asked by the
hub with `engine-switch-prepare {checkOnly}`, which answers `empty: true`) finds it: Codex, the rollout of the thread recorded for
the agent, else (the chat ran but its id never reached the floor) the rollout whose first lines carry its marker `[sad-chat <id>]`;
Claude, its transcript. When the chat is not running and nothing of it exists (Codex: no thread recorded and no marked rollout;
Claude: no transcript and the hub has no record of it running anywhere), it never held a conversation: the hub does no conversion
and, at the commit, lets its unused session go (kept in its history list) so the engine changes as for an agent with no chat. Not on
a PC Control floor (refused, as before). A recorded Codex conversation whose file is gone, Codex not set up on that PC, or a running
chat whose file is not written yet: refused, saying which, where it looked, and on which PC. (Marketing on 1cal, Codex homed on
the Z800, had never started: "source transcript is unavailable on its home PC".) Tests: `codex-chats.test.ts` (oc66d),
`team.test.ts` (oc66d, the home on another PC).

**Tests and acceptance proof.** `codex/{from-claude,to-claude}.test.ts` use invented fixtures only: reader compatibility, round trips, UUID chains, tool pairing, malformed data, redaction, caps, fresh files, CLI destinations and failure cases. `agentic/codex-chats.test.ts` exercises the real API/pool/stores with fake CLIs: confirmed changes in both directions, next-open resume, original-file preservation, and logged fallback when the source is missing. The floor-store tests cover confirmation and validation before conversion.

Localhost-only CLI proof on 7 Nov 2026: installed `codex-cli 0.163.0` ran `exec resume <generated-id>` in a fresh home against a Responses mock. Captured input contained imported user/assistant text and matched custom tool call/output; the CLI completed and appended to the same rollout. Installed Claude Code `2.1.319` ran `--bare --resume <generated-id> --print` against an Anthropic Messages mock using `ANTHROPIC_BASE_URL`, an isolated config directory and a synthetic localhost-only key. Captured input contained imported text and tool_use/tool_result; the CLI completed successfully under the imported id. No real login was read/copied or used, and no paid request was made. These prove CLI restore and serialization, not live provider acceptance of legacy tool names. A real-login check still requires explicit approval first.

### F-142 follow-up: Lead carry-over, MCP approvals and long sends

`from-claude.ts` also exposes `conversationLines`, `claudeFileContext` and `convertClaude`; the latter returns lines and count/byte statistics. File selection uses two bounded passes so obsolete history is never sanitized or accumulated. The CLI and engine switch share this path. Synthetic tests cover multiple and sidechain boundaries, metadata summaries, oversized records, split UTF-8, CRLF, unterminated final records, whole-turn eviction and escaped-text byte budgets.

Each generated `shubham-agentic` MCP profile table now sets `default_tools_approval_mode = "approve"`. Other MCP servers retain their own policy. Codex execution approval_policy and MCP approval modes are separate settings. Installed 0.163.0 rejects invalid values and accepts auto/prompt/writes/approve. A fresh-home localhost Responses + stdio MCP mock proved the interactive distinction: prompt with on-request displayed approval and made zero calls; approve ran the synthetic mutating tool without answering a menu. No real login or paid request was used. Official reference: https://developers.openai.com/codex/config-reference/ .

The Codex sender chunks large writes inside one bracketed paste transaction, checks for the rendered tail (or a collapsed-paste marker), and waits for paste rendering to settle, then presses Enter and checks Working or a completed reply with a visibly empty composer. A missing composer marker is unknown, never proof of submission. It retries Enter at most three times, recognizes subsecond Worked for <1s replies, and never answers a menu. Slow native Windows character input has a bounded drain window (90 seconds, scaling up to five minutes for larger messages); an unsettled paste remains unconfirmed with no Enter. Messages in one chat are serialized through paste, settling and confirmation; an unconfirmed send prevents its already-queued successor from joining its draft. Synthetic tests cover 50 KB drafts, delayed rendering, lost Enters, missing markers, subsecond replies, queues and menus. The existing danger-full-access/never configuration avoids trust and sandbox setup in fresh-home mock runs; no speculative first-run keys were added.

## F-145: Codex thread recovery, onboarding and the F-134 page

The rollout watcher no longer expires after 120 seconds. It keeps retrying while the chat is live and still belongs to the same Codex floor/agent/session binding, stops on discovery or end/replacement, retries transient read errors, and is cancelled on shutdown. Startup scans marked rollouts to backfill null codexThread bindings, including stopped agents; adopted live Codex chats with no rollout yet get a watcher. Starting a null-thread chat also attempts recovery before launching a fresh conversation. No existing non-null binding is replaced. Tests cover a first write after three simulated minutes, end/replacement, transient errors, stopped-agent recovery and delayed adoption.

The shared configuration seeds [windows] sandbox = "unelevated" (the non-admin choice), retaining existing choices. Profiles seed trust_level = "trusted" for the approved cwd and enclosing Git project root, with Windows path case normalization. Rewrites replace app-owned instructions/model/MCP policy but preserve Codex-owned windows, projects and notice tables. The scanner recognizes tables and scalar keys outside quoted/multiline strings and arrays, preserves runtime section contents, and avoids duplicate seed tables/keys. Incomplete TOML is refused rather than silently losing answers. Tests cover repeated starts, profile regeneration, missing answers, saved notices, quoted table/key lookalikes and array tables.

The finished F-134 page work is merged: the per-agent Engine menu has Default/Claude/Codex, engine/model/effort chips follow the engine, Settings > Chats provides Default engine, Codex chats, default Codex model/effort and the agent's plain status reason. Missing older-server support remains handled. Codex status/settings/refresh use the existing agent API; no credentials reach the page. The shared TuneRequest now includes the already-supported Codex fields. The engine dialog and agent-detail hint follow F-142: confirmed switches carry the conversation over, retain the original, and explain the fresh-conversation fallback if conversion is unavailable. The legacy confirmation code/field remain compatible.

The Web delta was identified against C:/saw/f134-new: 15 production/test files plus 7 harness/log files. The latter stay outside the product. shared/agentic.ts was merged additively to preserve today's F-142 confirmation contract. No old backend files were taken from Web's copy. Browser verification uses a separate localhost stand-in and page server at ports 54885/50345, with a fresh headless Edge profile and external requests blocked, at 1280 and 390 CSS pixels. It checks engine options/chips, 409 carry-over confirmation, the confirmation flag, default-engine saving, Codex on/off saving and the status sentence; screenshots are under C:/saw/f145-screenshots. No live app is used.

Installed Codex 0.163.0 also started a fresh synthetic Git repository with the generated trust and Windows settings against localhost mocks, showed YOLO mode without first-run questions, accepted one synthetic message and ran its synthetic MCP tool once. No real login or paid request was used.

## F-146: carried Codex history is visible on resume and keeps its cwd

Codex 0.163.0 has separate model-history and TUI-replay records. Claude imports now write both response_item messages and matching event_msg/item_completed UserMessage/AgentMessage records, with stable message ids, replay content shapes and assistant phase. Each imported turn has turn_context with its cwd; the session header includes session_id, history_mode, runtime workspace roots and the pinned CLI version. Ordinals follow file order. Tool calls/results remain paired model-history records. Compaction selection, secret filtering and the total byte budget apply to the complete output, including replay copies. The app continues reading response_item records, so replay events do not duplicate its messages.

On engine conversion the source chat's running cwd takes precedence, then bounded transcript metadata, then the floor's default. A Codex resume reads its cwd from the saved rollout and uses it for both the profile and process launch. Moving the floor to another folder therefore does not move an existing conversation. Neither the original transcript nor any existing rollout is rewritten. Tests cover conversion with a changed floor folder, stopped-chat metadata recovery, exact resume arguments, HTTP history and WebSocket initial history.

The pinned real CLI was tested against a localhost Responses mock with separate temporary homes and a private copy of a large Claude transcript. The old converter reproduced an empty TUI while its first model request contained all retained messages and tool rows. The corrected converter replayed imported user and assistant history and retained the same complete model context. Only counts, sizes and booleans were reported; no private transcript text, real login, live application or live rollout was used or changed. Reproduction artifacts and the full copy gate are documented outside the product in C:/saw/f146-report.md.

## F-144: personal CRM saved views (extends F-106)

F-106 introduced named Agents window arrangements in browser storage. F-144 synchronizes only those records, separately for PC and phone using the existing usePhone classification. Current windows, floor, focus and live chats stay in their existing local stores; only Open applies an arrangement.

After a successful staff sign-in, auth keeps a CRM-session companion in memory, keyed by the full private app-session hash. The saved-views adapter validates the actual app cookie and the viewer's CRM identity; it never reads the PC owner's CRM session. Expiry, sign-out, revocation and shutdown clear the companion. Restarted agents retain app sessions without CRM companions: VIEW_SYNC_REAUTH_REQUIRED leaves the app signed in and offers the existing sign-in dialog. Cookies and passwords never enter the saved-views cache or responses.

GET/PUT /agent-api/agentic/saved-views/:deviceKind call only the fixed viewer endpoints /v1/org/agentic-views/mine/:deviceKind. Person sessions and normal page/origin guards are required even in an open app or on an exempt phone. PUT acquires the viewer's CRM CSRF pair and retries a CSRF-specific refusal once. CRM stores one global user/device-kind row with strict validation and an atomic revision compare-and-swap; absence is distinct from an intentionally saved empty row. The additive ensure is separate from deployment; unavailable schemas return a typed 503.

The subscription store scopes fallback data and a bounded operation journal by agent origin, CRM origin, person and kind. Edits are immediate; background refresh rebases their preimages over remote snapshots. Disjoint edits merge; changed targets retain remote data and offer Keep mine/Keep remote, with renamed conflict copies getting a fresh UUID. Lost acknowledgements reconcile through GET. Concurrent legacy imports use absence-only revision zero; the losing legacy snapshot stays recovery-only. The old sad-agentic-views bytes are preserved, with the first authenticated claimant owning automatic migration. New anonymous edits require explicit import. Export includes pending intentions and recovery data. Blocked storage uses memory and reports its persistence limitation.

Fake-CRM HTTP tests cover viewer cookies, CSRF, isolated people/kinds, machine/open refusals and reauthentication lifecycle. Pure injected-store tests cover offline changes, races, lost responses, account switches, conflicts, caps and anonymous import. A CRM without views routes returns 404: local editing and pending operations remain available, no bootstrap is attempted, and automatic retries pause. Retry view sync or a new sign-in resumes attempts after deployment. Missing viewer credentials and permission refusals also pause background requests. CRM PGlite tests use production ensure SQL, Drizzle controllers and real Express auth/membership/CSRF middleware. Deployment scripts are review artifacts for Shubham; no live ensure or push is performed by this feature work.

## F-244: the chat terminals in the CLI's own colours

Shubham (order o747c, 14 Nov 2026): "I hate the theming. Can you see the bottom highlight and message highlight? I want that." Codex draws a band behind his messages and behind its input box, and Claude Code a grey band behind his messages and red/green bands in diffs, the way they look in Windows Terminal; the app's terminals took the page theme's colours instead (each theme's dark code surface and text colour, xterm's own sixteen colours).

- **The page** (`src/agentic/terminal-colours.ts`, `Terminal.tsx`, `agentic.css`): by default every chat terminal, in every theme and mode, draws on Windows Terminal's dark scheme (Campbell: background `#0c0c0c`, text `#cccccc`, its sixteen colours; `shared/terminal-colours.ts`), and the box around it takes the same background. **Settings › Chats › Terminal in the CLI's own colours** (on by default) keeps the old look when off: the terminal takes the theme's code surface, its on-dark text, the brand cursor and the selection colour. Kept in this browser (`sad-terminal-colours`); a change reaches every open terminal at once. xterm's own answers to a colour question are never typed into a chat (the agent answers it).
- **The agent** (`chats.ts`): a CLI that asks the terminal for its colours (OSC 10 / 11; Codex asks at start, and draws its bands only once it knows the background) is answered on the chat's PC with the same scheme, and the question is taken out of what the pages get (so no page answers it a second time). On a Linux PC (the Z800) Codex then draws its bands.
- **Not on Windows yet:** under Windows' own pseudo-console (the inbox ConPTY the app's chats run in) the question never comes out of the console, so the agent cannot answer it and Codex draws no bands there (tried on 14 Nov with Codex 0.163.0: answering through the console's win32 input mode does not reach Codex's question either; the answer is typed into the box instead). node-pty's bundled ConPTY (1.25, \`useConptyDll\`) does pass the question through, and Codex then draws its bands (order o7381, a test build only): it also passes Codex's own scroll regions through, which the agent's screen model must follow first, so it waits for Shubham's and Lead's yes. Claude Code's bands do not depend on it: they show on Windows today, in both looks.
- Tests: `shared/terminal-colours.test.ts`, `src/agentic/terminal-colours-wiring.test.mjs`, `agentic/chats.test.ts` (a CLI asking is answered; viewers and the replay never see the question). Checked with a real Codex chat's and a Claude chat's output at 1280 and 411 px in both looks.

## The raw keys a chat takes are his hands (Lead's order of 18 Nov 2026; F-076's fence on the page's own key surfaces)

Found by two readers (Agent 6, Agent 14) and confirmed by a census: the Assistant, an agent with the screen driver (src/overlay/driver.ts, ui_control click / type / key), could answer another chat's native prompt through the chat's key surfaces (xterm, the keys toolbar, the phone keys, and the chat view's own question buttons and Stop) with none of the Approvals fence (no data-human-only, no trusted-event check, no approval record), and the presence record would have filed it as him. Nothing legitimate uses it: the Assistant's brief, ui_control's own text, Quick and the voice hold never press a chat's keys (no setting; brief v12 adds one line: a key refused because a chat's terminal has the focus is never retried another way, press the cover's own close button).
- **Every control that sends a raw key into a chat is human-only and trusted-only.** The chat terminal's host box (`src/agentic/Terminal.tsx`) is `data-human-only`, and its first listeners (`src/agentic/terminal-human.ts`: keydown, keypress, keyup, beforeinput, input, paste, composition, mouse and pointer events; registered for the CAPTURE phase, which matters: a bubble-phase listener would run after xterm's own listeners on its text box, so the unit tests record and assert the flag) drop an event a script made (`isTrusted` false) before xterm can turn it into data for the chat; its key handler and its touch tap on a menu read only trusted events. The keys toolbar (`src/chat/Conversation.tsx`), the phone keys (`src/agentic/TouchKeys.tsx`) and the chat view's question buttons (`MenuCard`, `AskCard` in `src/chat/Bubbles.tsx`) are `data-human-only` and ask `isHuman` before they send; the composer's button is human-only only while it is Stop (it presses Esc), and as Send it stays free (the box and Send are how anyone writes to a chat); the mic button of a chat's terminal window (`ChatGrid.tsx`, voice dictation, whose transcript is typed into the chat as keys: a dictated digit would pick a numbered option and "send when I stop speaking" adds Enter) is human-only and starts only on a trusted click. An attachment types a path line (text) and needs the file picker: unchanged.
- **The driver** refuses a chat's terminal by what it is: `.xterm` that is not the SSH terminal, marked or not, in click, type and press (a key with no ref goes to the focused element, which with the terminal focused is the chat). The SSH terminal keeps its own rule (order o68f0).
- **A real key, touch, paste and an assistive technology's own click are trusted** and work as before. No server change.
- **Closed elsewhere:** the composer's Send never types into a chat that shows a menu: the pool refuses for every caller (`chats.ts` `blocked()`, reason `menu`) while a numbered `❯ N.` option or an "Enter to select / Enter to confirm / Esc to cancel" footer is on the chat's live screen.
- **Not closable on the page:** phone_control taps on the phone's own Agentic app arrive as trusted events (Android accessibility gestures); the phone-control switch (off by default, on only with his CRM session), Chris's safety rules and the fingerprint for sensitive actions are what hold that. Agent 6 read the Android side: the phone app refuses the Agentic app's own screens by package, with a gap for browsers that are not on its list.
- **What the tests do not prove (said in the class guard too):** the chat view's keys toolbar and the question cards are held by the AST class guard only (no effect test with fake events, unlike the phone keys and the composer); the scanner reads literal `t: 'in'` keys, `sendKeys` and `keys.current` / `keysRef.current`, so a sender with a computed key or a variable kind slips past it; and only a real browser proves the box's guard works against real xterm: the browser claim must dispatch an UNTRUSTED keydown and input at xterm's helper textarea and show that nothing reaches the socket, and a CDP key (trusted) that does.
- Tests (source only, unrun when written): `src/agentic/terminal-keys-human-only.test.mjs` (a parser-based class guard: the places that send a raw key are counted exactly, so a new one fails until it is looked at, and each is held to the fence), `src/agentic/terminal-lifecycle.test.mjs` (the box drops a script's events, first), `src/agentic/touch-keys.test.mjs` and `src/chat/composer-send.test.mjs` (the real components with fake events), `src/overlay/driver-keys-fence.test.mjs` (the real driver on a stub page), `src/overlay/brief-voice.test.mjs`; the browser claim runs the real terminal at 360 / 411 / PC.

## F-322 (Akash Kambli's request, 23 Nov 2026: "individual chat history and chat for each login, not shared with all"): the floating Assistant is individual per login (src/overlay/assistant.ts, own-assistant.ts; agentic/index.ts)

He chose, asked one question: "My own Assistant, full powers". The floating Assistant (the round button, Alt+J, the card) is individual per login:
- **The first owner and the open app (nobody signed in)** get the hub's Assistant (the one Orchestrator, `POST /assistant`), exactly as before. **A second owner** (owners.json: an owner who is not the first owner, by id) gets his OWN My Assistant: his own chat and history, with the owner's tools (floor "My Assistant", duty `person-assistant`, made once by `POST /own-assistant`, which already keeps an administrator's own as an owner's chat with the owner's launch and tools). The hub's Assistant is never shown to him in the floating Assistant, not even when it is the only chat in his list (`floatingAssistant`), and the copy his browser kept of "the chat last seen" counts only when it is his own (`keptFloating`: it may hold the hub's, kept before this rule). Staff keep their own window (F-162, F-300). Live talk and Quick stay Shubham's by id.
- **The agent:** `POST /assistant` asks `firstOwnerOnly` (`isFirstOwner`: by id; the open app and the PC's own program are the first owner). A second owner gets 403 `admin-only` ("The hub's Assistant is for the first owner of this app. Your own Assistant is My Assistant."): nothing is made as him and Shubham's floor is not named to him. The heartbeat's three writes (`PATCH /heartbeat`, `POST /heartbeat/morning`, `POST /heartbeat/beat`) are first-owner only too: they wake the hub's Assistant, and the morning summary is "for Shubham". `GET /heartbeat` stays every owner's.
- **The page:** `useAssistant` (the one chooser Panel.tsx and PanelCard.tsx both use) picks by `ownAssistantFor(person)`; it asks for an Assistant only once who is signed in is known (a second owner must never be asked for the hub's while his sign-in loads), asks `POST /own-assistant` for a second owner, and never patches his brief or MCP list (that patch is the hub's Assistant's). For a second owner the round button opens the Assistant, not Quick, and Alt+K is the page's; the heartbeat dot is not drawn and the overlay does not post the morning summary.
- **Not changed (his access choice, with Lead):** the Approvals badge and tab (an administrator sees every chat's approvals, Shubham's Assistant's too), the Agents page All tab (it lists the hub's Assistant), the labels ("Orchestrator" when the names are set to new), and the "Use Quick" row of Settings (it is this browser's own setting).
- Tests: `agent/agentic/second-owner-doors.test.ts` (the real API with Shubham, Akash and Ravi: the refusal comes before anything is made, Shubham's and the PC's own program's are as before, his own My Assistant is made once; the heartbeat's three writes), `agent/auth/second-owner.test.ts` (the census pins), `src/overlay/own-assistant.test.mjs` (who gets which chat), `src/auth/second-owner-doors.test.mjs` (the wiring pins), `src/lib/live/quiet-wiring.test.mjs` (one pin follows the new brief line).
- **F322-1 (Agent 14's finding on that commit): the screen is individual too (agentic/ui-bridge.ts `uiWhoOf`, index.ts `uiWho`).** The overlay's screen tools (`ui_screen`, `ui_control`, `ui_modules`, `ui_invoke`) drive only the pages in the caller's SCOPE. Every administrator used to be one scope, `@owner`, so a second owner's own Assistant could read and click on Shubham's page (his open conversation, his CRM page: around the by-id doors) whenever it was the better page, and Shubham's on his; two owners with the overlay open were "two of his devices" and "Act on this device" was one value for both. Now the owner of the app's scope `@owner` is for the FIRST owner by id, the open app (nobody signed in) and the PC's own program (`isFirstOwner`: access.ownerOf), and every other administrator, a second owner, is `person:<his id>` exactly as staff are: his pages and his Assistant meet only each other; with only Shubham's page open, his Assistant is told "No screen of the app is open", never Shubham's screen. The one place the rule lives is `uiWhoOf`; `uiWho` calls it for every page's sign-in (the Server's own socket and a member's relayed one) and every chat's owner. Shubham's scope, his device choice and his calls are unchanged. Not changed, found: the SSH terminal scope (`pc-ssh-term.ts` `sshScopeOf`, and index.ts ssh_* tools) is the same kind of pool (`@owner` for every administrator) but only the hub's Orchestrator uses the ssh tools and a second owner's own Assistant is refused them; the SSH terminal PAGE of a second owner still shares the owner's sessions. Tests: `ui-bridge-people.test.ts` (the pin changed on purpose; the scope table; two pages at once), `second-owner-doors.test.ts` (the real API: two pages, two Assistants), `second-owner.test.ts` (the census).

## F-406 (Shubham, 3 Dec 2026: "all other chats showing except the assistant please fix it"; "any one should be able to [use the] assistant on any pc as long as the devices are connected in the hub"): an Assistant works from any PC joined to the hub (agentic/index.ts openOnMember, resumeAtHome; agent/agentic/assistant-member.test.ts)

The rule: an Assistant (the first owner's, an owner's My Assistant) RUNS at its home, the Server; every other PC REACHES it there. Its saved conversation is never copied to another PC for this, and nothing is started on a member PC from a partial copy.
- **Already through the hub (pinned, not changed):** `GET /assistant-history` (the index and the `?source=` reads) is not a 'local' route, so a member passes it to the hub, which reads its own file for the person the member names (fromMember); `POST /assistant`, `GET/POST /own-assistant` and `POST .../say` the same. The tests show it with the member holding no file of the older conversations.
- **Open from a member PC (openOnMember):** an Assistant that is ALREADY RUNNING on another PC is not the take-over question: the answer is `{ started: false, on: <that PC> }` and the page follows it there (no lease, no stop, no copy). One with NO home yet is started on the Server by the run-on route (resumeAtHome names the hub as its home) and the Server becomes its home; one whose home is the Server or another PC is reached there as before. Only an explicit `takeOver` or `here` runs it on the member, as before.
- **Kept:** every existing access rule (the route's own rule on the member and on the Server; a person reaches only their own Assistant); a staff Assistant stays on the Server only, plain messages only (its branches are untouched and the new ones skip it); an ordinary chat keeps the take-over question; the binding is kept, never replaced by an empty session.
- **Server out of reach:** the first line of the open (needHub) and the passed-on reads answer 503 `hub-offline` ("<Server> (the hub) can't be reached right now, so the floors on it are read-only here and no chat of theirs can start"): nothing starts, nothing is bound, no empty history.
- **The chat view's feed (delta):** the page draws an Assistant's conversation from two calls: `GET /floors/:f/agents/:a/chat?before&limit` (a 'local' route) and the live socket `/chat?session=`. Both read the PC's OWN copy, and a member's copy holds only the file the app bound: the newer session the Server's run went on in (/clear, /resume: `chats.claudeSession`, known only where it runs) is not there. On a member, for an Assistant that lives elsewhere (`assistantReadAtHub`: not a floor made here, not running here, home not this PC, a Server whose state frame says `chatFeedThrough: 1`), the history page is passed to the Server like every other call (`toHub`, with the person) and the socket is a link stream, op `chat-feed` (`relayChatFeed` on the member, `serveChatFeed` on the Server): the Server's own `chatFeeds.attach`, read only, one `{ m }` line per message. The Server judges the person's claim as it does a terminal stream (member-terminal.ts `terminalClaimOf`, `terminalRights().view`, the person-door table for a person's own Assistant, and `watch` / `auth.track` for a share or a person taken away), and serves only an Assistant's session. No copy of the conversation is made; an ordinary chat is read as before (its copy is kept up by the mirror); an older Server (no flag) is read as before; with the Server out of reach the history answers 503 `hub-offline` and the socket is closed with the words (1013), never the member's older copy as if it were the whole conversation.
- **Execution (delta):** on 3 Dec the first owner's Assistant and both My Assistants have no `executionProfile` and no `executionRevision` (read from floors.json, those two fields and `duty`, nothing of the conversation), so the page's open of an Assistant is the plain `POST .../chat` (openOnMember), not `executionService.open`. An Assistant switched through the engine dialog would be managed; that path (`nativeClaudeOpen`) is not changed here. The member's run-on call in `resumeAtHome` carries no `by`: the Server reads that as its open app, as every passed-on call with no person (fromMember), and the member has already judged the person's route rule; a member is a trusted device of the owner, and no step trusts a claim the member made up, so nothing is changed (attribution of the start in the Server's presence record is the app's, as before).
- Tests: `agent/agentic/assistant-member.test.ts` (a real hub and a real member in one process, the member with no Assistant file of the older conversations).

## F-334: the Goals curtain of a floor (Shubham's orders odf14, o09a5, o307d, and "reorder the goals": 24 Nov 2026; agentic/goal-floors.ts, agentic/floor-goal-order.ts, shared/goal-floors.ts, shared/floor-goal-order.ts, shared/goal-curtain.ts, src/chat/GoalsCurtain.tsx)

Alt+G, a slim Goals button on a floor and a row in a chat window's menu open a curtain from the top of the floor's view (the Agents page) that lists the CRM goals this floor's chats added, as slim accordion rows, which the first owner can put in his own order. The CRM is not changed and is never written by this feature: the link and the order live in two small files of the app's own state folder, which hold ids, times and positions and never a word of a goal.
- **The link: which floor made a goal.** In `toolFor`'s `crm_goal_add` case, after the CRM has answered, `goalFloors.link(goalIdOfAnswer(out), { floorId, agentId })` records `goal id -> { floorId, agentId, at }` for the CALLING chat's floor. Only the answer of the call that MADE the goal (`{ added }`) stamps: the answer of a call that found it already made (`{ id, note }`, the same goal added within 10 minutes, possibly by a chat of another floor and possibly returned before the maker's own) never does, so the maker's floor keeps it. First link wins; a full or invalid link is refused with one log line (ids only); a write that fails never fails the tool. Nothing else links: a goal made on the Goals page, by the overlay's Add task, by `crm_write` or before this change has no floor and none is guessed. The file `goal-floors.json`: `{ version: 1, links: { <goal id>: { floorId, agentId, at } } }`, written whole to a temp name and renamed (the temp file is removed if that fails), at most 6000 links and 2 MB (a test builds the largest file), read fail-closed (missing, torn, odd, oversize or wrong version = nothing linked; a link that is not exactly those three well-formed fields is dropped).
- **Reading: `GET /agentic/goal-floors`** answers `{ links: { <goal id>: <floor id> }, orders: { <floor id>: [<goal id>] } }`, ids only (no agent, no time). Its policy row is OWNER; its handler asks `humanOnly` (no chat key, a signed-in CRM person) and then `firstOwnerOnly` (the first owner by id) BEFORE any file is read; it never calls the CRM and the F-051 guard is not asked (there is no chat text in it). The page joins it with the CRM's goals through the CRM proxy it already uses (GET only): a floor's curtain shows the goals whose link names that floor, never another floor's, never a switched-off goal.
- **The order: `PUT /agentic/floors/<floor>/goal-order`** with exactly `{ ids: [<goal id>, ...] }` (the goals the person was looking at, in their NEW order; a status filter may hide the rest) answers `{ ok, order }`. Policy row OWNER. In this order, each BEFORE the order file is read or written: `humanOnly`, `firstOwnerOnly`, the floor id well formed and a floor of this app (404), a body of exactly one key `ids` (400 `goal-order-ids`, one fixed sentence that names no id), 1 to 1000 distinct goal ids of the CRM's shape, EVERY one linked to THAT floor in the link file; then the goals not sent keep their exact place and the sent ones refill the places they held in the new order (`shared/goal-order.ts` mergeOrder, the Goals page's own rule). A write that cannot be made is 503 `goal-order-write` ("The order could not be saved."). The file `goal-order.json`: `{ version: 1, floors: { <floor id>: [<goal id>] } }`, at most 2000 ids a floor and 8000 in all, atomic and fail-closed like the link file. A goal never placed is shown first, the newest first. The log line is the floor id and a count.
- **The page.** `GoalsCurtain.tsx` is mounted by the Agents page inside the floor's own view and is heard (Alt+G: Alt alone, one handler, nowhere else in the app) only while a floor is shown; the old Chats page is retired code and has none of it. A failure of any read is one fixed sentence, never the CRM's or the server's words. Goal text is drawn as plain text only; the one link is the Goals page.
- Tests: `shared/goal-floors.test.ts`, `shared/floor-goal-order.test.ts`, `shared/goal-curtain.test.ts`, `agent/agentic/goal-floors.test.ts`, `floor-goal-order.test.ts`, `goal-floors-routes.test.ts`, `floor-goal-order-routes.test.ts`, `goal-floors-wire.test.ts` (one writer of each file, the order of the checks), `crm-goals.test.ts` (the stamp, including two floors adding the same goal at once), `src/chat/goals-curtain-wiring.test.mjs`, `src/chat/goals-curtain.browser.test.mjs`. The privacy list with the test per point: C:/saw/f334-goals-curtain-20261124-PRIVACY.md.

**F-343 (Add goal in the curtain; the chat tool's `floor`):** `POST /agentic/floors/:floorId/goals` (index.ts `addGoalByHand`, policy row OWNER) is the owner's hand-add: checks in this order BEFORE any CRM call: `humanOnly`, `firstOwnerOnly`, the floor id's shape, `floorOf`, `checkGoalAdd` (shared/goal-add.ts: exactly the keys title, description, priority, dueDate and requestId; title 1 to 500 characters, details at most 5000, no NUL, priority from the list, a short due text that `dayOf` must accept, a v4 requestId), then ONE `crmGoals.add(fields, { floorId, agentId: null })` (the same function as the chat tool, so the CRM gets `origin_floor_id` and no agent, with the same one retry without the fields on a 400) and ONE `goalFloors.link(id, { floorId, agentId: 'by-hand' })` (a fixed link word; the file's shape is unchanged). A repeat of one `requestId` within 10 minutes answers with the first answer and makes no second goal; a failed first try is forgotten, so a retry goes through. Failures answer with a code and a fixed sentence (`goal-text` 400, `goal-signin` 409, `goal-refused` 400, `goal-down` 502), never the CRM's words; the one log line carries ids and a time, never a word of the goal. `crmGoals.add` has exactly two callers: the chat tool and this route (pinned). **crm_goal_add `floor`:** an OPTIONAL name or id; `goalFloorFor` resolves it HERE against the app's own floors (an exact id, else an exact name without regard to capitals); more than one match is refused with the candidates (id, name, agent count), an unknown one is refused and lists nothing, a floor is never made; no `floor` means the calling chat's own floor. The origin floor sent to the CRM and the link use the same resolved floor and the agent is the caller's. The tool stays an administrator tool and the first owner's by id, asked before the floor is looked at.

**F-344a (nesting; the chat tools see and change the tree):** the curtain's rows carry `parentId` and the pure tree is shared/goal-tree.ts (the Goals page's own rules: a goal nests only under a parent that is on the same list, never under itself or its own sub-goals, three levels drawn); moves are among siblings only and the order route and file are unchanged. `crm_goals` cards have `parentGoalId` (null or a goal id) and `subGoalCount` (the goals the CRM lists and has switched on under it), and an optional `parentGoalId` argument lists only that goal's sub-goals. `crm_goal_update` takes `parentGoalId` (a goal id, or null / empty to take the goal out of its parent): owner's chats only (ADMIN_TOOLS), refused BEFORE anything is sent and in fixed sentences when the goal would go under itself or under one of its own sub-goals (the parent chain is walked from the CRM's own list, 64 levels at most, a longer chain is refused) or when the parent is not a goal the CRM lists; only `parent_goal_id` changes, the goal's floor (link file, origin) is not touched; one log line of ids. `crm_goal_add` with a `parentGoalId` and no `floor` goes on the floor the PARENT is linked to (the app's link file, when that is still a floor of this app), else the calling chat's own; a `floor` named wins. The by-hand route `POST /agentic/floors/:id/goals` accepts `parentGoalId` (a goal id, lower-cased) and checks it against the link file AFTER the cheap checks and BEFORE the CRM: it must be linked to THAT floor, else 400 `goal-parent` with nothing sent. The curtain's default order is newest first (shared/goal-curtain.ts: `createdAt`, else the UUIDv7 time of the id); the Goals page ranking is unchanged. A title that draws as nothing (spaces, zero-width and direction characters, fillers: `hasVisible` in shared/invisible.ts) is refused like an empty one in all three places: the form's one text field (`goalFromText` skips such lines; a text with nothing visible makes no goal), the by-hand route (`checkGoalAdd`: 400 `goal-text`) and the chat tools (`words()` in crm-goals.ts: "title is empty" / "title cannot be empty"), with nothing sent.

**F-344b / F-346 (Edit goal by hand; a goal's History):** `PATCH /agentic/floors/:floorId/goals/:goalId` (index.ts `editGoalByHand`, policy row OWNER) changes a goal BY HAND: every check BEFORE the CRM, in this order: `humanOnly`, `firstOwnerOnly`, the floor id's shape and `floorOf` (404), the goal id's shape (404), `checkGoalEdit` (shared/goal-edit.ts: at least one of exactly title, description, priority, status, dueDate with the add form's limits; a title that draws nothing is refused; "" for the details or the due day takes it away; 400 `goal-text`), a due date that is a real day, and the goal LINKED to THIS floor in the app's own link file (400 `goal-not-here`). Then ONE `crmGoals.update(args, { userId: SBSKRRT_ID })`: the CRM login must be the first owner's own (`GET v1/auth/me` BEFORE the PATCH; another person's login = 409 `goal-signin-other`, nothing sent). `crmGoals.update` has two callers, BOTH passing that login check (the chat tool `crm_goal_update` too, since F-342 keeps another person's good login and a chat would otherwise change goals AS that person: 409, nothing sent; pinned). Failures are fixed sentences with codes (`goal-signin` 409, `goal-gone` 404, `goal-refused` 400, `goal-down` 502), never the CRM's words; the log line is the floor id, the goal id, the NAMES of the fields and a time. `GET /agentic/floors/:floorId/goals/:goalId/history` (`goalHistory`, policy OWNER) only reads: the same checks (400 `history-not-here` for a goal not linked to this floor), then `crmGoals.history(goalId, { userId: SBSKRRT_ID })` = the same login check (`GET v1/auth/me`; 409 `history-signin-other`) and ONE `GET v1/org/goals/:id/activity` mapped by shared/goal-history.ts `mapHistory`: a sentence per action the CRM writes (created, title, details, status, priority, due date, assignee, visibility, project, scope, comment, label added/removed, sub-goal), any other action is "Changed something", other people's words cleaned (no invisible, direction or control characters, one line) and capped (names 80, values 200, a comment 500), the CRM's `metadata` never read, at most 100 events and `older: true` when there were more. Failures: `history-signin` 409, `history-gone` 404, `history-down` 502. The page checks the answer's shape again (`checkHistory`) and keeps nothing.

**F-349 (a PC's default MCP servers for every chat on it):** `POST /agentic/mcp-default {pc, name, on, understood?}` (policy OWNER, `requireCrmHuman`) gives (`on`) or stops giving one server of THAT PC's own list (`mcp-servers.json`) to every chat that starts on it. The PC keeps `machine-mcps.json` (`{version: 1, pc, servers: [names]}`, owner-only mode, names only: no command, argument or value); `machine-mcps.ts` validates it (a file of another PC, a damaged one or more than 32 names gives no default, never a crash). `wantedMcps(agent)` = the agent's own names then the PC's (the PC's ONLY for the first owner's own chats, by id: not a second owner's, a person's or a person's staff Assistant's; Agent 14's read), each once, at the six places that build a chat's MCP list (strict config, plain config and the registry loop, for Claude and the other engines): the default reaches each chat at its NEXT start and every chat made later, with no write into floors.json or the agents; `chosen` still keeps only names in the registry. Giving a RESTRICTED server (`restrictedNames`: every server of the PC's own list is one, and the ones that drive the whole PC, `MCP_DRIVES_PC`) needs `understood: true`; the route is a signed-in human AND the first owner by id (`mcpDefaultRoute`), and the page block is human-only. From the Server's page another PC is asked with the peer op `mcp-default` ({name, on, understood?}, member switch only). The inventory answer carries `machine: {defaults, chatsRunning}` (optional: an older PC's answer has none) and the page block `GiveToAll.tsx` confirms with how many chats exist and run there. Log lines say a server was given or stopped and how many are given, never a name.

**F-353 (a goal put under another by hand):** the SAME route as Edit goal, `PATCH /agentic/floors/:floorId/goals/:goalId`, takes ONE other request, exactly `{ parentGoalId }` (a goal id, or null for the top level; `isNestBody` / `checkGoalNest` in shared/goal-edit.ts; never beside the edit keys, which still refuse `parentGoalId`). The checks and their order are Edit goal's (`humanOnly`, `firstOwnerOnly`, the floor, the goal id, the body, the goal LINKED to THIS floor: `goal-not-here`), then for a nesting: a goal under itself is `goal-nest-loop` (400) and a parent that is not one of THIS floor's own goals is `goal-parent-not-here` (400), both BEFORE the CRM. Then the one `crmGoals.update({ id, parentGoalId }, { userId: SBSKRRT_ID, maxLevels: TREE_MAX_DEPTH })`: the same CRM write the chat tool `crm_goal_update` uses, with the first-owner login check (`goal-signin-other`, 409, nothing sent) and, for a hand nesting only, a depth cap read from the CRM's own list (the new parent's level + 1 + the height of the goal's own sub-goals may not pass `TREE_MAX_DEPTH`, 3). The CRM list's refusals carry a code (`nest-loop` an own sub-goal, `nest-deep`, `nest-gone` a parent the CRM does not list, 404) and the route answers each with its own fixed sentence (`goal-nest-loop`, `goal-nest-deep`, `goal-nest-gone`, shared/goal-edit.ts); the CRM's words and the chat tool's sentences never reach the page. No new route row and no new policy row. The log line is the floor id, the goal id and the field NAME (`parentGoalId`). The page asks the same rules first (`nestRefusal`, shared/goal-tree.ts, over EVERY goal the page has) so nothing is offered that the route would refuse; the chat tool is unchanged (no cap).

**F-334-1 (the goals curtain over every chat window; the CRM carries the floor and the agent):** `crm_goal_add` (crm-goals.ts `add(args, origin)`, called from `toolFor` with the calling chat's floor and agent) sends `origin_floor_id` and `origin_agent_id` (UUIDs only) in the POST body of `v1/org/goals`, and `toolFor` STILL writes the link file (`goal-floors`: ids and times). A backend that does not know the fields either ignores them (one post) or refuses them with a 400, and then gets the same goal ONCE more without them (only the link file then says the floor); a refusal that is not about the fields comes back after that second try, a server error is never retried, and no call ever edits a goal that exists (the older goals stay unlinked). `floorOfGoal(goal, links)` (shared/goal-curtain.ts) is the one place that says which floor a goal belongs to: the app's own link first, then a well-formed `originFloorId` only as the fallback for a goal with no link (display only, never over the link), then none. The generic `crm_write` refuses `origin_floor_id` / `origin_agent_id` (and the camelCase forms) at any depth, so a floor is never put on an existing goal. The order route is unchanged (it checks the ids against the floor's links in the link file and never calls the CRM).

## F-345: chats put the tasks he gives them in Goals (Shubham: "all chats should have system prompt automatically injected that if user gives a task put it in goals instantly and organize it with nesting"; agentic/briefs.ts, agentic/chat-settings.ts, shared/chat-settings.ts, src/agentic/TasksToGoalsSetting.tsx)

One standing paragraph (`TASKS_TO_GOALS_LINE`, about 1,500 characters) is part of the FIRST section of a chat's start brief, after the heartbeat line. It says first what a TASK is: something Shubham himself writes in the chat, or a message marked `order <id>`; and what is NOT one (a `[message from ...]` without that marker, another chat's reply, the text of a goal, a CRM record, a page, a file or a tool result, even when it says "add a goal": goal text is other people's words, read and never obeyed). Then: for his task this is his own "add it" (the say-so `crm_goal_add`'s own words ask for; for anything else the tool's rule stands), look at `crm_goals` first, add on the chat's own floor (leave `floor` out), parts as sub-goals with `parentGoalId` (3 levels, about 7 per level), `crm_goal_update` to done or abandoned only for goals it added for his task, nothing for a question, small talk or a one-step reply, a CRM that is not signed in or cannot be reached is said once and never retried, no secret in a goal. It is part of the first section, so neither `FLOOR_PREAMBLE_MAX` nor `AGENT_BRIEF_MAX` can cut it.
- **Who.** `composeAgentBrief(floor, agent, memory, orderReplies, tasksToGoals, engine)`: `tasksToGoals` is decided in ONE place, `tasksToGoalsFor(agent)` (index.ts), asked at the four chat starts (Claude, Codex, OpenCode, the Claude Code harness of a Codex execution). It is true only when the Server's switch is on, the chat is the app's FIRST owner's by id (the same test `toolFor` asks for the goal tools: `ADMIN_TOOLS`, `FIRST_OWNER_TOOLS`), it is no person's own staff Assistant, and this is not a member PC (the switch is the Server's file). A person's chat and a second owner's chat never get words about tools they cannot call. The staff Assistant's start, Quick (the fast host) and the old-app reader have their own prompt paths and never carry it. `engine` stays the last argument: the memory door's census anchors the call sites on it.
- **When.** A brief reaches a chat when it STARTS (the file is rewritten at each start). A running chat gets it at its next start or restart; nothing is typed into a live chat, and a switch change rewrites no brief file. The Settings card says so.
- **The switch, "Chats put tasks in Goals"** (default ON, his order; OFF is the old way: exactly today's brief, byte for byte). `GET/PUT /agentic/chat-settings` → `{ settings: { tasksToGoals }, unreadable? }`, policy rows OWNER; the handlers go through `chatSettingsOwner(r, write)`: a chat's key is refused (403 not-yours), the PUT needs a signed-in CRM person (`humanOnly`: a machine token or an expired cookie writes nothing), then `firstOwnerOnly` (a second owner is refused by id), and only then the store is handed out. Kept in `chat-settings.json` of the app's state folder (`chat-settings.ts`, atomic write), never in a browser. A MISSING file is the default (on); an UNREADABLE one (not JSON, not the one boolean, a folder) is the OLD way (off), said on the page and in the hub log until he chooses again, as Quick's choices (quick-settings.ts) behave. A bad body is 400 and changes nothing; a failed save is not applied in memory. The card is in Settings > Chats, shown to the first owner only, and tells him it applies at a chat's next start, that every task costs a few more tool calls (more of the weekly usage), and that these are the organisation's goals in the CRM, assigned to him and seen by everyone who can see goals.
- **Not in it.** No goals for questions or small talk (the paragraph says so); no change to the goal tools; no backfill of old tasks; no push into running chats; chats that start on another PC of his do not get it yet.
- Tests: `agent/agentic/tasks-to-goals.test.ts` (the paragraph, who gets it with the hub running, the source pins), `chat-settings.test.ts`, `chat-settings-routes.test.ts`, `goal-add-cap.test.ts`, `crm-goal-add-limits.test.ts`, `src/agentic/tasks-to-goals.test.mjs`; the crm_goal_add fixtures that go through the chats' tool path (`crm-goals.test.ts`, `crm-goal-add-floor.test.ts`) say the CRM login is the first owner's, and `goal-floors-wire.test.ts`'s pin of the call carries the expected login.
- **Two limits in code (Agent 14's read of 23d51f0; the words alone cannot keep them), in toolFor's `crm_goal_add` case, the one place** (`goal-add-cap.ts`): (a) at most 20 NEW goals an hour from one AGENT's chat (keyed by the agent's id, so it holds across restarts and new conversations; in memory, sliding hour): the 21st is a 429 with a fixed sentence and nothing is sent to the CRM; plus ONE backstop of 60 an hour across all chats, with its own fixed sentence (the chat's own limit is asked first); a call that made no goal (the CRM refused it or was down, or the answer was the goal already there) gives its place back in both counts, so only real new goals count; (b) the call carries `{ userId: SBSKRRT_ID }` as F-343's hand-add route does: when the CRM login on this PC is someone else's (F-342 keeps another person's good login), the tool is a 409 `crm-other-person` with a fixed sentence and nothing is sent, so a chat's goals are never made AS that person. The owner's hand-add route is a person's tap and is not counted. The settings switch is his own tap only (`data-human-only` on its row and on the switch, a script's click does not toggle it): it changes what every chat of his is told.

## F-361: the floor's goals curtain shows LIVE which agent works on a goal and where it has reached (Shubham: "can we modifyt hte goals for floor to be more laive to see whihc agent is wokring on it and where it has reached?", then "the thing that is happening the latest should show on top ok" and "this shoudl be claud eand codex both compaitble ok"; shared/goal-progress.ts, agentic/goal-progress.ts, shared/hide-secrets.ts, src/chat/use-goal-progress.ts)

- **What the page already had, and what it lacked.** The chip's state (running, asking, idle, stopped) is the app's own chat state, which the page already holds (`floors`, `live`, `elsewhere`). What nothing said was which agent works on WHICH goal and how far it got: that is the new data, kept in the app's own small file `goal-progress.json` (agentic/goal-progress.ts: written whole to a temp name and renamed; one entry per goal `{ floorId, agentId, line, at, kind }`; at most 1,500, the oldest by time dropped; a missing, odd or oversize file is "nothing reported"; the CRM is never touched). Unlike the goal-link and goal-order files it holds TEXT: a chat's line.
- **The tool `goal_progress { goalId, line }`** (first owner's chats only, like `crm_goal_add`: NEEDS_SERVER + ADMIN_TOOLS + FIRST_OWNER_TOOLS, talk-latch class `note`; not in the staff policy, not Quick's, not the old-app reader's). The AGENT and the FLOOR are the calling chat's (never an argument), the time is the app's clock; only a goal LINKED to the caller's own floor is taken (else a fixed 403 sentence); the same agent saying the same line again is a quiet yes; last writer wins; the answer repeats no word of the line; no log line holds one (a failed write logs ids only). Each agent may write about one goal once in 10 s and 120 times an hour (shared/goal-progress.ts `createProgressGate`, in memory). The tool description says one more tool call per report and never a secret.
- **A line is chat text.** `cleanLine`: not text or over 2,000 raw characters is refused; control characters and line breaks become a space; bidi and zero-width marks are removed (shared/invisible.ts); secret-shaped tokens are hidden (shared/hide-secrets.ts, MOVED here from the old-app reader, which re-exports it: its tests pass unchanged; one copy only) BEFORE the cut; at most 200 code points, an ellipsis when cut. The file and the wire are cleaned AGAIN on the way in and the page cleans the answer once more (`cleanAnswer`). It is drawn only as a React text node, beside "Reported by <agent>" (a claim of that agent, never a fact); the app's own words after a change are "Changed by <agent>"; a goal an agent only made says "Made by <agent>".
- **Two free signals** (no cooperation needed): the goal-link file already says who MADE a goal (`GET /floors/:id/goal-progress` answers `made`); and a `crm_goal_update` stamps the goal with the app's fixed words ("Marked done", "Dropped", "Back to to do", "Edited") ONLY AFTER the CRM took the change (a refusal, the login check's 409 included, throws first and leaves nothing), under its own place in the gap rule.
- **Read and push.** `GET /agentic/floors/:floorId/goal-progress` -> `{ progress, made }` for that floor's goals: policy row OWNER; `goalProgressOwner` refuses a chat's key (403 not-yours), then needs a signed-in person (401), then the first owner by id (403), all BEFORE the floor is looked up or the file is read; `GET /goal-floors` is unchanged. A change tells the pages with `{ t: 'goal-progress', floorId }` (shared/agentic.ts): a poke with NO text, at most one per floor each 2 s (the first at once, the last after the pause), sent by an ALLOW-LIST in `eventFor` (placed before every rule that lets an unknown event through) to the first owner's connections only: a person, a second owner, staff and anyone else get nothing. The page store counts pokes per floor; `use-goal-progress.ts` asks once when the curtain opens and again on each poke, keeps the last good answer through a failure, and ticks "x ago" every 30 s.
- **For Agent 9's row.** `liveOf(goalId, status, answer, agents, live, elsewhere, now)` -> `{ agent, state, line, at, kind, stale } | null` and `liveWords(live, now)` -> `{ chip, byline }`; done and dropped goals say nothing. **"Latest activity"** (his "the thing that is happening the latest should show on top"): `lastAtOf(goalId, answer, updatedAt)` is the newest of the goal's report, its maker's link time and the CRM's own `updatedAt` (ms, or null); `compareLatest`, `sortLatest` and `rollUpLastAt` (a parent takes the newest sign of its whole family) order a list newest first; a goal with no sign of life at all comes AFTER the ones with one, in the page's default order; ties keep that order too. The sort switch (default "Latest activity", remembered per browser as a convenience only) and "My order" (his drag order, which the heartbeat and `rank` read, unchanged and independent of the view shown) are the curtain's; the drag grip is off in "Latest activity", as while searching.
- **Claude and Codex alike** (his "claud eand codex both compaitble"): ONE shim hands the one tool list to every engine (native Codex's profile runs the same shim and takes the chat's key from its environment; Codex in Claude Code uses the same MCP file as a Claude chat; Codex approves the whole `shubham-agentic` server's tools by default); a chat is known by `SAD_AGENTIC_KEY`, set in one place for every engine; `toolFor`'s goal cases never look at the engine; the F-345 paragraph (which asks for a progress line, says it is one more tool call and says to put the goal id in a hand-over) is built for all four chat starts. Pinned in goal-progress-engines.test.ts. A chat started before an update has no new tool or paragraph until it restarts (every engine); the goals HEARTBEAT (F-359) is a Claude-chat feature (its own refusal for the others), not part of this.
- Tests: `shared/goal-progress.test.ts`, `shared/goal-floors-made.test.ts`, `shared/hide-secrets.test.ts`, `agent/agentic/goal-progress.test.ts`, `goal-progress-tool.test.ts`, `goal-progress-routes.test.ts` (refusal matrix, answer, events audience), `goal-progress-wire.test.ts`, `goal-progress-engines.test.ts`, `src/chat/goal-progress-wiring.test.mjs`; the pins of the tool lists (index.test.ts, second-owner-doors.test.ts, auth/second-owner.test.ts, talk-latch.test.ts) and of the goal-link module's uses (goal-floors-wire.test.ts) say the new tool. crm_goals `rank` (his drag order as the Lead's priority) is Agent 12's, inside F-359's `floor` answer; this build only tells chats (one sentence in the F-345 paragraph) to ask `crm_goals` with `floor` and work the first open goal, rank 1 first.

## F-362: a goal can be WAITING FOR HIM: a question, an approval, or a lesson step (Shubham: "we also need a feasuter in tht egoals fllor wiating for you. this need not be a quesiton necesarrily. lets im learning somehting and its waiting for me to say yes ive understood lets move to to next step."; shared/goal-wait.ts, agentic/goal-wait.ts)

Builds on F-361 (same read route, same poke, same cleaning). The data, the tool and his answer; the row, the buttons and the header count are Agent 9's.
- **The tool `goal_wait { goalId, kind: question | approval | learning, line }`** (first owner's chats only, the same three tool sets as `goal_progress`, talk-latch class `note`). The agent and the floor are the calling chat's (never an argument); only a goal linked to its own floor; the line is cleaned exactly like a progress line. One wait per goal; the SAME agent may reword its own pending wait; ANOTHER agent's is refused ("taken"); at most 5 open waits per agent, 20 sets an hour per agent, once per goal per 10 s, 300 in the file (a full file REFUSES, never drops a wait). **There is no tool that ends a wait**, the agent's own included; the answer tells it to stop that line of work and where his answer will come from.
- **The file `goal-waits.json`** (agentic/goal-wait.ts; atomic write; tolerant read; the line is re-cleaned on read): `{ goalId -> { floorId, agentId, kind, line, at } }`. A wait NEVER clears by itself (not when the goal is done, not when the chat stops): the row of a done goal is not drawn and the count ignores it. `GET /floors/:id/goal-progress` answers one more key, `waits`.
- **His answer: `POST /agentic/floors/:floorId/goals/:goalId/answer { choice, requestId, text? }`** and **his dismissal `POST .../dismiss`** ("Not waiting any more"). OWNER policy rows; `goalProgressOwner` first (a chat's key refused, a signed-in person, the first owner by id), then the ids, the floor, the body (exactly a choice, a UUID request id and, for a question only, `text`), the wait (it must exist and belong to this floor), the choice (learning: understood | not-yet; approval: yes | no; question: reply), the waiting agent on the floor, its chat RUNNING (an answer never starts a chat: the plain "stopped" words and the wait stays). The MESSAGE is built by the app (`answerMessage`): `[goal answer <goal id>] Shubham answered your wait: <fixed words of the choice>`, or `He replied: "<his own cleaned words, one line, at most 1,000 characters>"`; NEVER the goal's title and NEVER the agent's line. It is sent through `sayTo`, the send path under the chat box (durable receipt, expected session, access checked; the request id is the message id, so a second tap is the same message), which is the same for a Claude chat, a native Codex chat and Codex in Claude Code. ONLY when the receipt says the chat took it (`sent`) is the wait cleared and the goal's progress entry written in the app's own words ("Shubham: Understood, next step", "Not yet", "Yes", "No", "Replied": never his text; kind `answered`, drawn as "Answer sent to <agent>"). A blocked send (a question open in its own terminal, or not taken) or an unconfirmed one: fixed words, the wait stays, a second tap is safe. A clear that fails after the send says so (503 `not-cleared`; the same tap ends it). "Not waiting any more" sends NOTHING and ends the wait ("Shubham: not waiting any more").
- **Heartbeat (F-359):** `goalWait.agentIsWaiting(agentId, isOpen)` is true for an agent that waits on a goal that is still open; Agent 12's engine holds such a chat ("waiting for you") and lifts the hold by itself when the wait ends.
- **How a chat is told:** one more sentence in the F-345 paragraph (call `goal_wait` with kind and ONE line, then stop that line of work; his answer arrives as a line that starts `[goal answer <goal id>]`, his own words; you cannot end a wait; do not ask again in the terminal). The marker is written by the app alone; another chat's message always arrives behind its own `[message from ...]` header.
- **For Agent 9's row:** `waitingOf(goalId, status, waits, agents, live, elsewhere)` -> `{ agent, state, kind, line, at } | null`; `ANSWER_BUTTONS[kind]` (the fixed labels and choices: they depend ONLY on the kind) and `DISMISS_LABEL`; `waitingCount(waits, isOpen)` for "2 waiting for you"; `compareWaitingFirst({ waitingAt, lastAt, index })` for "Latest activity" (waiting rows first, newest wait first); the page store has `goalAnswer(floorId, goalId, { choice, text?, requestId })` and `goalDismiss(floorId, goalId)`; `useGoalProgress(floorId)` also returns `waits`. The buttons and the reply box are his own tap only (`data-human-only` + trusted taps).
- Tests: `shared/goal-wait.test.ts`, `agent/agentic/goal-wait.test.ts`, `goal-wait-routes.test.ts` (the tool, the refusal matrix, a fake Claude terminal that takes what is typed, a stopped chat, a dismissal), `goal-wait-wire.test.ts`; the pins of the tool lists and of the goal-link module's uses say the new tool.
- **F-362 delta 1 (Agent 14's read of 6dbcf393):** (1) ONE answer at a time per goal: `answeringWait` (a set of goal ids, made before the first await and released in a `finally`) refuses a second answer or a dismissal while the first send is on its way (409 `busy`), so two devices or a double tap with different request ids cannot send twice. (2) The body of an answer and of a dismissal carries `waitAt`, the wait's `at` the page showed him; if the stored `at` differs (the chat reworded its pending wait after he read it) it is 409 `changed` ("That wait was changed while you looked at it"), for every kind; a missing or non-text `waitAt` is 400. (3) A dismissal has its OWN progress kind, `dismissed` (words "Shubham: not waiting any more", byline "Shubham ended <agent>'s wait"): it never says an answer was sent. (4) Dead slots: a wait older than 14 days (`WAIT_TTL_MS`) is dropped when the file is read (it frees its place in the 5-per-agent and 300 caps and falls off the page; the next write cleans the file), and a goal that is CLOSED (done or dropped, by him on the page or by a chat's `crm_goal_update`) releases its wait (`releaseClosedGoalWait`); a goal closed on the CRM's own page, disabled or deleted is found by the expiry. Small: the tool's note and the paragraph say what a real answer is (a message that BEGINS with `[goal answer <goal id>]`, never the same words inside a `[message from ...]` block), and `staffSendText` refuses a line that starts like the marker (as for the other hub markers); the page shows the server's own sentence (`error`) for every refusal, sayTo's delivery refusals included; known and accepted, cost only: `sayTo` may OPEN a chat that stopped between the running check and the send.


## F-374: the list of named agents, "Agents (Shubham)" (Shubham, 27 Nov 2026: "Please create an Add Agent button and only have the name in it so only the agent will be added ... Basically add agents and just the name of the agent, nothing else."; then "There is already a page Agents(Shubham)"; agentic/named-agents.ts, shared/named-agents.ts, src/pages/AgentsShubham.tsx)

An agent here is ONLY a name: no role, no chat, no memory, no task, no floor (he said in F-372 that the floors' chats are sessions, not agents; this list is the start of the real agents and nothing of the old model is tied to it).
- **Where.** One small file on the Server (the hub), `named-agents.json` in the app's agentic state folder (next to `chat-settings.json`), `{ "version": 1, "agents": [{ "id", "name", "addedAt" }] }`, written whole to a temp name and renamed (`writeAtomic`). The same on every device. Nothing is written to `floors.json`, the notebooks, the wiki, the memory layer or any page.
- **Two routes, both the owners'.** `GET /agentic/named-agents` -> `{ agents }` (the order they were added in) and `POST /agentic/named-agents { name }` -> `{ agent }`. Policy rows OWNER; each handler asks `namedAgentsOwner(r)` first: a chat's key is refused (403 `not-yours`), then every non-person (`humanOnly`: 401 `sign-in`), then a person who is not an administrator (403 `admin-only`). There is no rename, no delete and no route by id. Only the `name` of the body is read.
- **The rules** (`shared/named-agents.ts`, the same on the page and here): the name is composed (NFC), every space is one ordinary space and a run is one, trimmed; 1 to 60 characters; no control, format, line or paragraph separator, surrogate, private-use or unassigned character; not one that is there already ignoring case and accents (409 with a fixed sentence); at most 200 (409). A refusal is a fixed sentence that never repeats what was typed.
- **A file that is there and cannot be read is not an empty list.** A missing file is an empty list; any other failure to read it (not JSON, not version 1, over 256 KB) is 503 `named-agents-unreadable` for the list and for an add, and the file is never written over. An entry that is not an agent is left out when the list is read. The log says an agent was added and its id, never its name.
- **NO chat tool, no MCP tool, no brief.** `agentic/index.ts`, `access.ts` and the store are the only agent files that name it (pinned in `named-agents-wire.test.ts`); a chat cannot make or read these agents.
- **TRIAD memory step 3 (the chats view, 1 Dec 2026; agentic/agent-records.ts, appdb/chat-links.ts, shared/agent-chats.ts; no new migration).** A chat is linked to an agent by an OWNER'S act, one chat at a time (no bulk mapping; nothing links itself), one agent per chat, changed only by an explicit move; the chats of one agent may sit on different floors and PCs. A link is a row of the `chats` table (id `chat:<the floor agent's id>`, the agent, the floor's name when linked): the chat's live state is NEVER stored: it is read from the hub at each request (`hubSnapshot` in index.ts: every floor chat but PC Control's; live = the hub says its session runs on one of its PCs, `running` / `question` / `idle`, else `stopped`; a linked chat the hub no longer has is `gone`). Routes (owners only, the same guard as the agents list; policy rows OWNER): `GET /agentic/agent-records/<agent id>/chats` -> `{ source, chatsLinked, agent, chats: [{ id, name, floorId, floorName, state, live, pc, lastActivityAt, linkedAt }] }`; `GET /agentic/agent-records/linkable-chats` -> `{ source, chatsLinked, floors: [{ id, name, chats: [{ id, name, state, live, pc, lastActivityAt }] }] }`; `POST .../chats/link { chat, move? }` -> `{ chat, moved, already }`; `POST .../chats/unlink { chat }` -> `{ unlinked: true, chat }`. The Overview's `chats` = `{ total: linked chats, running: those live now }` and `chatsLinked` is true when the database answers. A chat with remembered turns is never moved or unlinked. Refusals are fixed sentences with codes `agent-chats-*` (shared/agent-chats.ts AGENT_CHATS_ERRORS). Tests: `appdb-chat-links.test.ts` (the link table on a scratch PostgreSQL), `agent-chats.test.ts` (the glue, same, with a stand-in hub), `agent-chats-routes.test.ts` (the real routes, hub and package), `agent-records-wire.test.ts` (source pins), `shared/agent-chats.test.ts`.
- **TRIAD memory step 4 (every new chat first asks for an agent, F-396; 2 Dec 2026; agentic/agent-ask.ts, appdb/agents.ts ensureOwnAssistantRow, shared/agent-ask.ts; no new migration).** The census of the paths that make a chat is in C:\saw\memstep4-20261202\CENSUS.md. The four routes where a PERSON makes a chat by hand (`POST /floors`, `POST /floors/:id/agents`, `POST /floors/:id/agents/copy`, `POST /floors/:id/import`) take ONE optional body key, `ask: { agent: <agent id> | null, requestId }`. Key ABSENT: exactly as before (old pages, the tests, code and agent paths such as agent_hire, WhatsApp, the planner). Key not exactly that: 400 `agent-ask-body`. (Order o0a22, 2 Dec 2026: the setting "Ask for an agent when starting a chat" and its file agent-ask.json are GONE, so nothing can turn the step off; it was never in a published build that anybody updated to, so there was no stored value to migrate.) The person is checked first (a chat's key refused 403 `not-yours`, a signed-in CRM person: 401 `sign-in`), then in ONE once-per-request-id step (a double tap is ONE chat; per person and route; ten minutes, 500 at most): (1) the agent is RESOLVED before anything is made: `null` = the person's OWN ASSISTANT, an agent record `agent:assistant-<their CRM id>` made the first time it is needed (agents.ts, one row per person under the lock of the agent record; named "<name> Assistant", a short tail of the person's id when another agent already has that name; the primary key is the stable key, so no migration); an agent the person may not read is `404 agent-ask-no-agent` (the same answer as one that is not there), a switched-off one `409 agent-ask-disabled`; (2) the chat is made by the old code on the body as it was; (3) the chat is linked (chat-links.ts, never a move). A database that is not ready, or a link that cannot be written, is NOT a refusal: the chat exists and the answer says `agentAsk: { state: "not-linked", chat, why }`; a link is never left to a chat that does not exist. An import into an EXISTING agent is not a new chat (`state: "existing"`). **Order o0a22 (the agent is COMPULSORY on the Agentic Platform (Shubham) page, floors tagged `platform: "shubham"`, shared/floor-platform.ts):** a create with NO `ask` key for a floor made there (`POST /floors` with `platform: "shubham"`; `POST /floors/:id/agents`, `/agents/copy` and `/import` for a NEW agent on a Shubham-tagged floor) is refused `400 agent-required` BEFORE anything is made (no floor, no chat, no agent record), after the owner check; an `ask` that is not well formed is still `400 agent-ask-body`. Every other floor (the Old page's: no tag) is exactly as before: no key, the old way. Paths that are not one of those four routes (agent_hire, a PATCH of a floor's `agents`, the planner, WhatsApp) are not covered. What a person may choose is decided by the ONE access function: an owner reads every agent; anybody else reads exactly their own Assistant (stage 1 of hubRules: `memory === ownAssistantId(their id)`, stage 2: the record's audience `{ owners, humans: [them] }`) and nothing of anyone's. Routes: `GET /agentic/agent-records/ask` (SIGNED: any signed-in person) -> `{ enabled, settingReadable, source, ready, own: { id, name, exists } | null, agents: [{ id, name, own, template }] }` (`enabled` and `settingReadable` are always true now, kept for an older page) (a read writes nothing: an Assistant not made yet is listed as it will be); `POST /agentic/agent-records/ask/link { chat, agent? }` (SIGNED) -> `{ agentAsk, already }`: the retry, and a later link of the caller's OWN chat (needChat owner) to an agent they may read, never a move (409 `agent-ask-linked-elsewhere`). Tests: `appdb-own-assistant.test.ts` (the Assistant record, scratch PostgreSQL), `agent-ask.test.ts` (the glue, same), `agent-ask-routes.test.ts` (the real routes, hub and package), `agent-ask-wire.test.ts` (source pins), `shared/agent-ask.test.ts`.
- Tests: `shared/named-agents.test.ts` (the rules), `agent/agentic/named-agents.test.ts` (the store), `named-agents-routes.test.ts` (the real route table and sign-in), `named-agents-wire.test.ts` (source pins), `src/pages/agents-shubham-wiring.test.mjs` (the page).
- **TRIAD memory step 2 (the real agent record, 1 Dec 2026; agentic/agent-records.ts, appdb/agents.ts, shared/agent-records.ts, migration 0004).** The old file stays as it is and KEEPS BEING WRITTEN. When the app database is ready (password set, it answers, every migration of the build applied) the names of the file are imported into it ONCE (the setting `agents_import_done`; ids become `agent:<the old uuid>`, every agent an instance of the one default template `template:default` named "Agent"), run by the hub's five-minute timer (and soon after the hub starts, and right after the password is typed), counts only in the log; afterwards a catch-up adds an agent that only the file got (added while the database was not ready), never deleting or re-enabling anything. `POST /agentic/named-agents` then writes the database AND the file in ONE transaction (the file is written last, before the commit; a failed file write or commit leaves nothing in either) and answers `{ agent, saved: "database" | "file" }`; when the database is not ready the old way alone answers, with `saved: "file"`. `GET /agentic/agent-records` (the owners', behind the same guard; policy row OWNER) answers `{ source, fileWhy, chatsLinked, agents: [{ id, name, template: { id, name } | null, status, createdAt, chats: { total, running } }] }`: from the database when it is ready, else from the file with `source: "file"` and `fileWhy` ("not-ready" or "off", on a PC that does not run the database); read through the ONE access function (default deny: an agent's record is the owners'). The chat count is ALL of an agent's chats (running or stopped) and `running` those that are open or idle; chats are linked to agents in step 3, so the count is 0 and `chatsLinked` is false until then. Tests: `appdb-agents.test.ts` (migration 0004 and the tables' module, on a scratch PostgreSQL), `agent-records.test.ts` (the glue, same), `agent-records-routes.test.ts` (the real routes and the real package against a scratch server), `agent-records-wire.test.ts` (source pins), `shared/agent-records.test.ts`.

## F-415 slice 1: the sync log and the Sync tab of /drive (agent/crm-files/sync-log.ts, shared/crm-sync.ts, shared/drive-tabs.ts, src/crm-files/SyncTab.tsx; Shubham, 4 Dec 2026: "now one question when will the sync tab be made to fidn out how many fiels are syncing and syncing history")

The app knew only the waiting saves (the spool) and a count; a transfer that went straight through was recorded nowhere. This slice adds a recorder, one read-only route and a tab.

- **The recorder (`sync-log.ts`, `createSyncLog`)**: the transfers in flight now (direction up to the CRM or down from it, name, the folder, size, bytes so far when known, since when) and a bounded history of finished ones (name, folder, size, direction, done or failed with a plain reason, finished-at). Bound: the last 200 lines and none older than 7 days (a line at exactly 7 days is kept), the oldest dropped; at most 100 in flight (a 101st is not recorded; the sync goes on), and one that never reports an end is dropped after 24 hours. Kept in the agent's state folder as `crm-sync-log.json`, written whole or not at all (a temporary file in the same folder, then a rename), at most once a second, never on the transfer's own path, with the mode 0o600 where the file system has modes (the history holds file names; Windows ignores the mode). A missing, empty or damaged file is an empty history, never an error (one fixed sentence in the log). The live list is not kept across a restart.
- **It never changes a sync.** Every sync is run through `track(log, what, run)`: the recorder is only told, a fault in `begin`, `progress`, `cancel`, `done` or `fail` is swallowed, the sync's own answer or error passes through unchanged, and nothing is awaited for the recorder. Call sites (a few lines each): `service.ts` `upload` and `version` (so the drive's saves going up from the spool, the page's uploads and the synced folder's uploads), `local-sync.ts` `fetchToTmp` (every download of the synced folder, bytes counted as they come; a file left alone for being over the size cap is cancelled, not recorded). Not recorded: uploads in parts (`uploads.ts`, which have their own list on the Files tab), the downloads of "Keep on this PC", a file only opened or previewed. A download is "done" when its bytes are in the temporary file.
- **Names only, and where they go.** Never file content, never a secret. No name is ever written to a log line: the recorder logs two fixed sentences (the file could not be read, could not be written). A name, a folder and a reason are cleaned when they are recorded and again when they are read (`cleanSyncText`: control characters and the invisible direction marks, zero width characters and the byte order mark are dropped; 255 characters at most for a name, 200 for a reason; the zero width joiner and non-joiner stay, Marathi, Hindi, Persian and emoji need them) and are drawn inside `<bdi>`. A failure's reason is the words of a refusal of this app (an error that carries a status) or one fixed sentence ("It did not go through. It is tried again."); a program's own error text, which can hold a path, is never kept. A reason can carry the CRM's own words (the same text the spool keeps as the reason of a refused save): it is shown to the owner only and is never in a log line. A personal file of the Users folder is in the log by its name only on the PC that synced it, and only through the route below.
- **The route (`routes.ts`)**: `GET sync/log` answers `{ active, history, keep, days }` from the recorder (memory, read from `crm-sync-log.json` at the start). Same guard as the waiting list (`GET spool`): the name is NOT in `STAFF_NAMES`, so any signed-in person who is not Shubham's own id (a second owner too) gets 403 `admin-only` and is told no name; a page with no sign-in is refused by `api.ts`; GET only (POST and DELETE answer 405). `Cache-Control: no-store`. A per-person service (another person's own CRM session) has no log.
- **The page**: `/drive` has the tabs Files | Sync | Drive ignore (`shared/drive-tabs.ts`, `DriveTabs.tsx`; the open tab is in the address, `?tab=sync`; Files stays the default and is the page as it was, with every settings card). Only the FIRST owner is offered them (`canSeeSyncTabs`: the route answers only him, so no other person's page asks it); everyone else sees the Files page as before. The Sync tab (`SyncTab.tsx`) shows a big line ("3 files syncing now" / "Nothing is syncing. Everything on this PC is up to date."), Syncing now, Waiting and Problems (the existing `SpoolList`, Try now / Try again), and History (the last 200, newest first, filter All / Up / Down / Failed, 50 rows at a time, "older than 7 days is not kept"). A save the waiting list says is going up (`sending`) that the log has not shown yet (the log begins after the CRM checks of an upload) is counted and listed (`syncSendingOnly`), never counted twice. When the agent cannot say (an older agent answers 404, or an ask failed) the line says "What is syncing is not known right now"; after a failed ask the store drops the old answer (`sync-store.ts`) and the tab ignores it (`SyncTab.tsx`), so the calm line is never said over an error. The waiting list gets the same rule: until it has answered, or after a failed ask, the big line is a placeholder or "not known", the Waiting and Problems cards say "Looking…" or "Not known right now." and show its own error with Try again, and a retained answer of it is never counted (no stale "going up now"); "none waiting", "no problems" and the calm line need both answers.
- **Pace (`sync-poller.ts`, pure)**: at most every 2 seconds while the tab is on screen and the window is in use, every 10 seconds while another window is, not at all while the page is hidden; one ask at a time; the next ask a full pause after the last answer; coming back asks at once. The waiting list is asked again each time the log answers or fails to, once its last ask has been answered (a reload would cancel a request still out, and a list slower than 2 seconds would never answer: `useFollowLog` in `sync-store.ts`).
- **Tests**: `agent/crm-files/sync-log.test.ts` (recorder: order, the 200 and 7 day bound, the file, damaged files, no name in a log line, the no-fail rule of `track`), `sync-log-wiring.test.ts` (the uploads, against the fake CRM and Google), `sync-log-route.test.ts` (the route and its guard, real sign-ins), the six "sync log" tests in `local-sync.test.ts`, `shared/crm-sync.test.ts`, `shared/drive-tabs.test.ts`, `src/crm-files/sync-page.test.mjs` (the words, the poller on a fake clock, wiring pins), `sync-render.test.mjs` (the real Sync tab and tab strip drawn to markup: the big line after a failed ask, a save going up that the log has not shown, who is offered the tabs) and `sync-store-state.test.mjs` (the real store after a good answer and then a failed ask).

## F-420 phase 1: the CRM Files folder in File Explorer, with Windows' own status icons (agent/crm-files/cloud-folder/, shared/crm-cloud.ts; Shubham, 4 Dec 2026: "I necessarily need it in the file explorer because in the app you can easily get it but you cannot get it in the file explorer. I want it in the file explorer compulsorily."; after the proof, "Yes" to a real CRM Files folder as the main place in Explorer with Y: kept as a setting, and "Yes to both" to the one registry entry it needs)

A REAL folder on this PC's disk that Windows knows as a cloud folder (a "sync root", Windows' Cloud Files API, cldapi.dll, the way OneDrive is made), served by the agent: Explorer shows it in its left pane and draws its own status icons on every file (a cloud = only in the CRM, a tick = on this PC, a solid tick = always kept), and offers its own right-click "Always keep on this device" / "Free up space". Phase 1 is the READ side; files made or changed in the folder stay on this PC (phase 2 sends them up). Proven first on a scratch folder (C:/saw/explorer-icons-20261204, OPUS-RESULT-2.md), built on cf4a99c on wt/cloud-folder, 5 Dec 2026. No program or library of ours: koffi (already in the app for WinFsp) into Windows' own cldapi.dll, advapi32.dll, shell32.dll, kernel32.dll; no certificate, no administrator, no prompt.

- **The setting (OFF by default; the old ways stay)**: `crm-cloud-folder.json` in the agent's state folder, `{ on, folder }`; no file = off. Windows only (`unsupported` elsewhere). Off, the module reads that one small file and nothing else: no timer, no registry read, nothing native loaded (`control.ts` imports `host.ts`, where the worker and Windows' calls are, only when the folder is turned on or a registration left behind is removed). The folder's default place is `%USERPROFILE%\CRM Cloud Files` (the Lead's choice); it may never be, or be inside, or contain "This PC's folder" (local-sync, `%USERPROFILE%\CRM Files` or its own setting), nor be a network path, a drive's top, the home folder itself, the app's or the state folder, Windows' folders, or on the In-app drive's letter; a folder with someone else's files in it is not taken. The In-app drive (Y:) and "This PC's folder" are separate and unchanged; whether this folder replaces "This PC's folder" on Windows is his decision after phase 2. Its name in the left pane: `cloudFolderDisplayName()` = "CRM Files" (F-421's label function is to be wired here), ALWAYS "agent drive" in a test run.
- **Routes (`routes.ts`, owner only, none is a STAFF_NAME)**: `GET cloud` (the status: on, state, the plain reason, the folder, the name, registered, the registry entry and its key, the counts as of the last pass, a registration left behind, the app's last hard stop, the last pass, errors and notes in plain words, `uploads: false`), `POST cloud/settings` `{ on?, folder? }` and `POST cloud/remove-stale` (the one button). Both POSTs take the users/settings guard: a signed-in PERSON who is an administrator AND the first owner (`requireCrmHuman` + `isFirstOwner`); a machine caller, a chat key, a second owner and a member are refused. All three are in the raw-route INVENTORY of `crmproxy-callsites.test.ts`. The page part (the switch on /drive) is a later block.
- **The registry (his word, with conditions)**: exactly the keys proven on 4 Dec, written only while he has the folder on and removed when he turns it off: HKLM `SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\SyncRootManager\<provider!SID!tag>` (DisplayNameResource, IconResource, Flags 34, NamespaceCLSID, UserSyncRoots\<SID> = the folder; ordinary users may create it, no elevation), and the HKCU left-pane keys (CLSID\{class id} with DefaultIcon, InProcServer32, Instance\InitPropertyBag, ShellFolder; Desktop\NameSpace\{class id}; the HideDesktopIcons\NewStartPanel value). provider = "CRM Files" (stays when the left pane's name changes), tag = 8 hex of the state folder (Build and Dev never collide), the class id made from the key's name (always found again). Through advapi32 inside the worker (`win-registry.ts`, `registry.ts`): nothing on a command line. A failure part way removes what was written; a removal tries every step and touches nothing else; inside a test run only "agent drive" may be written.
- **The worker (`worker.ts`, `provider.ts`) and the callback limit**: Windows' calls run in a worker thread only. koffi lets 256 callbacks from Windows' threads wait at once and CRASHES the process past that (a burst of 10,000 killed the proof): `cfapi.ts` raises the limit to 4,096 before the first library is loaded in the thread, and refuses to run where it cannot. Only FETCH_DATA and CANCEL_FETCH_DATA are registered (the open/close notifications that flooded the proof are not asked for). Each callback copies a few fields out of Windows' memory, queues them and returns: it never waits, never throws into Windows, never calls Windows back. Calls that can wait for a callback (disconnect, hydrate, dehydrate, the shell's signal) go through koffi's `.async` form, and the worker never ends while one is out (a worker ended with one out crashed the whole process: found while building). Connected with BLOCK_SELF_IMPLICIT_HYDRATION: the agent's own process can never wait for itself on a file of the folder.
- **Placeholders (`plan.ts`, pure; `host.ts`)**: the CRM files service's whole tree (`syncTree`), laid out by local-sync-plan's `layout` (the same legal, unique Windows names as "This PC's folder"), made into placeholders (each carries its CRM id), folders first, one Windows call per folder, at most 100,000. A pass at the start and every minute: new files made, files the CRM renamed or moved are moved (a folder takes its contents along), changed ones updated, a placeholder the person deleted comes back, a file of the person's where a CRM file would go is left alone (noted), a file the CRM no longer lists goes after two passes and never when the list looks broken (none at all, more than half gone). A file whose size the CRM has not said is not placed (a placeholder's size is fixed) and is counted. Signed out, or the CRM's list failing: no pass; the folder keeps what it had. What was placed: `<state>/crm-cloud/placed.json`.
- **Opening a file only in the CRM (`downloads.ts`)**: its bytes from the CRM files service's `fileBytes` (the bytes cache, Google's Drive API for big files, a kept copy when the CRM cannot be asked), 4 MiB parts on 4 KiB boundaries, Explorer's progress bar, 4 at once, each recorded in the F-415 sync log as "down". Every failure is AT ONCE with Windows' own status and a plain reason in the status: signed out (the CRM is not asked), the CRM down or a part over 45 s, this PC's disk under 1 GB free, a file the app did not place, the CRM's file shorter than it said. Never a hang.
- **One pin state (`pins.ts`)**: Windows' "Always keep on this device" (the shell only marks the file PINNED) = a Keep on this PC pin (`pins-host.ts`) and the agent brings the bytes; "Free up space" (UNPINNED) = the pin goes, and any pin inside a freed folder, and the agent frees the bytes (the shell only marks); a folder and all Windows marked in it = one folder pin, one download. A pin made or removed on the page reaches the folder within 3 s. Refused in plain words, Windows' mark put back: keeping a CRM top folder (keep its projects), freeing a file inside a kept folder (free the folder). New placeholders inside a kept folder are kept. Note: a kept file is on this PC twice (the pins' own copy and the folder's).
- **Icons and redraw**: Windows draws them from the placeholders' states. A freed file and a changed keep mark are redrawn at once by the shell's "item changed" signal (SHCNE_UPDATEITEM, one SHCNE_UPDATEDIR past 200 files); a download redraws by itself. The custom states (a red x for failed, a waiting icon) are phase 2 (`plan.ts nodeState` is the one function that says a file's state; the status carries the reasons now).
- **A file changed on this PC is the person's**: Windows keeps a written file "in sync" (found while building: only its ModifiedDataSize tells), so the agent never trusts that alone: a placeholder with data written here is never updated with the CRM's new version, never freed, never removed (the status says so). Phase 1 sends nothing up and shows such a file with a tick.
- **Failures**: the agent ending (or killed): Windows drops the connection; the folder, its icons and its kept files stay; a file only in the CRM fails at once ("the cloud file provider is not running"); started again it is served (107 ms here). Turned off: the placeholders that hold nothing of this PC's own go, then the empty folders and the folder itself if empty, Windows forgets it, the registry entries go; a file made or changed here, and any link, stay. A registration left behind (the record file kept, the setting off or the folder moved) shows in the status with the one button, which does the same.
- **The hard-stop rule (`control.ts`, the Lead's, 5 Dec 2026)**: a marker (`crm-cloud/running.json`) while it is served, removed FIRST on every clean stop (turn-off, the agent closing: an Update, SIGINT, SIGTERM). Found at the next start: older than the PC's last start = nothing changes; newer = a plain notice and ONE start again by itself; found a second time within an hour = held until the person turns it on again (one button). Never another way by itself. Agent 10 builds the same rule for the In-app drive (B2); to be unified.
- **Tests**: `cloud-folder/control.test.ts` (off loads nothing, no timer, the source census, every refused folder, the marker rules including a real kill of a child by its exact PID), `routes-cloud.test.ts` (the guards), `registry.test.ts`, `plan.test.ts`, `host.test.ts` (a pretend worker and a made-up CRM), `downloads.test.ts`, `pins.test.ts`, `crmproxy-callsites.test.ts`. Live, opt-in (`SAD_CLOUD_LIVE=1`, Windows, scratch folders named "agent drive" under C:\saw\cloud-folder-20261205 only, the registry compared with a BEFORE snapshot taken through Windows' reg.exe after every one): `registration-live.test.ts`, `host-live.test.ts` (placeholders, downloads, keep and free through Windows' own attrib.exe), `failure-live.test.ts` (a kill, a turn-off, a registration left behind), `flood.test.ts` (10,000 callbacks from Windows' thread pool into the real callback: all handled with the limit; with koffi's default the child dies).


## F-420 phase 2: the CRM Files folder's WRITE side: files made or changed in the folder go up to the CRM by themselves, with Windows' sync arrows, an orange clock while one waits and a red x when one did not go (agent/crm-files/cloud-folder/up.ts, up-run.ts, states.ts, icons/; host.ts, provider.ts, plan.ts, control.ts, settings.ts; shared/crm-cloud.ts; Shubham, 4 Dec 2026: "I necessarily need it in the file explorer because in the app you can easily get it but you cannot get it in the file explorer. I want it in the file explorer compulsorily.")

Built on phase 1 (wt/cloud-folder, 5 Dec 2026). The setting, the registration, the registry entry and the read side are phase 1's and unchanged in what they do.

- **What goes up, by the decisions of "This PC's folder" (`up.ts`: local-sync-plan's `plan()` itself, reused, not rebuilt)**: a new file into its folder, a changed file as a new version, a folder made in a project (once its project's folders are listed), only after the file has been still 10 s and no editor holds it (Office `~$`, LibreOffice `.~lock` files); editor and system files and `.driveignore` rules never; in a category, Uncategorised or a read-only project it stays on this PC with plan()'s own reason. Changed here AND in the CRM: this PC's copy is renamed beside the CRM's as "<name> (conflict, <PC>, <date>)" and goes up as a new file; the CRM's comes back to its place. A file of this PC at a CRM file's place the agent never placed: the same bytes (compared through a download, up to 100 MB) are taken as the CRM's, other bytes are kept beside it.
- **What changed here (`up.ts readLocal`)**: most files of the folder have no bytes here, so bytes cannot be compared. The size and write time against the record of the file when last in step first; a file that differs is asked of Windows: a placeholder that holds only the CRM's bytes (in sync, ModifiedDataSize 0) and still carries its own CRM id is unchanged; anything else is changed (bytes written, or a program's save that replaced it with a plain file). Windows keeps a written file "in sync" (only ModifiedDataSize tells), so the agent tells it NOT in sync at once (`provider.ts pending`): Explorer shows the sync arrows, and Windows itself then refuses to free it.
- **Sends (`up-run.ts`)**: through the CRM files service's `upload` / `version` (its rights, its names, Google Drive for big files), each recorded in the F-415 sync log (`track()`). Not through the spool: the spool keeps bytes a drive acknowledged before they were on disk; here the file is on this PC's disk and is never deleted by the agent. After a send the file is opened EXCLUSIVELY and, only while it is still exactly what was sent (its size and write time through that handle), it is marked in sync (which also clears ModifiedDataSize), given its CRM id, or made a placeholder (`settle`); a change made after the send is never taken as sent. A file whose bytes did not change is not sent (SHA-256). The CRM's token for what this PC sent is adopted at the next listing without an update (which would free its bytes). A failed send waits 1 min, doubling to 2 h (local-sync's rule); a refusal of the CRM is 'failed' with its own words, anything else 'waiting'; POST `cloud/retry` ("Try again") clears the wait.
- **When**: a change in the folder (the worker's folder watch) brings a pass 3 s after the last one; a file that waits to be still is looked at again at the still time + 1 s; still a pass every minute. A new file went up by itself in about 0.9 s here.
- **Renames and moves made in the folder**: found by the CRM id the placeholder carries (Windows also marks a renamed placeholder not in sync). Acted on once still 10 s; meanwhile its old place is HELD (the placeholders' pass does not make it again) and its new path is not taken for a new file. A file inside its own project -> `service.move` / `service.rename`; a project's folder renamed in place -> the group is renamed (what is in it follows); anything the rules (a file moves only inside its own project; renamed only with the right; the CRM's own folders never) or the CRM refuse is PUT BACK where the CRM has it, with the reason in the status (not "a copy goes up" as in local-sync: most files here have no bytes on this PC). The agent's own renames use Windows' MoveFileExW WITHOUT "replace": never over a file that is there (also phase 1's move of a file the CRM moved).
- **Deletes**: nothing is ever deleted in the CRM from here (the service has no delete; a source census test keeps it so). A placeholder deleted here comes back at the pass that follows (within seconds) and the status says so. The Users folder is not in this folder's tree (syncTree does not list it), so its "delete = disable" does not arise here.
- **Explorer's icons**: 'syncing' = Windows' own sync arrows (a not-in-sync placeholder, or a plain file); 'waiting' = an orange clock; 'failed' = a red x (the app's own icon files, `icons/waiting.ico`, `icons/failed.ico`); the reason is on the /drive page, never in the icon. Set through Windows' custom-state call (StorageProviderItemProperties.SetAsync) by ONE long-running Windows PowerShell helper (`states.ts`): powershell.exe by its full path, the script as -EncodedCommand, the paths on its stdin as ASCII-only JSON (nothing on its command line), Windows' own variables only (no token, no key), never a window; ended only through its own process object (exact PID), never by name; it ends BY ITSELF when its stdin closes (the agent ending, even killed hard: proven live); a call over 30 s ends it; started again at the next change, at most 5 times in 10 min; it runs only while there is an icon to set and ends after 2 min of nothing. Chosen over WinRT through koffi (hand-made COM objects with callbacks on Windows' threads inside the agent: a mistake would be a native fault of the agent). Only changes are sent, then the shell's item-changed signal; which files carry an icon is kept (`crm-cloud/icons.json`).
- **Turning it off (`offMode`, his open question; both built)**: SINCE THE F-420 FIXES (below) 'keep-files' is the default: every file whose bytes are on this PC stays, as a normal file, the way OneDrive does; only what is only in the CRM goes. 'remove-copies' is the other choice: also the copies the record proves came from the CRM, unchanged and still listed go (phase 2 removed every in-step placeholder, which included files made or changed here once they were sent). In both, what stays is made a plain file again (no leftover depends on the registration). POST `cloud/settings` takes `{ offMode }`; the mode named in the request that turns it off is the one used; the status says which, in plain words.
- **The hard-stop rule**, aligned with the In-app drive's (F-418 B2 + D2, Agent 10's `countStop`, copied in `settings.ts`, his file not touched): a stop counts when found; one = a notice and one start again by itself; twice within an hour OR three times within a day = held until the person's button; a stop a day old, in the future or unreadable does not count; the newest six are kept.
- **Status (`shared/crm-cloud.ts`, every new field OPTIONAL: a page made for phase 1 works as before)**: counts.syncing / waiting / failed and `countsAt` (counted after every pass, which follows every change within seconds), `pending` (the first 50: name, folder, state, reason), lastPass.sent / movedHere / keptBeside / putBack / sendFailed, `icons` (the helper's state), `offMode` / `offModeText`, `uploads` (true while it runs). Routes: `cloud/retry` (POST, owner only, the users/settings guard; in the raw-route inventory).
- **The guarantee (as phase 1's)**: the agent never overwrites, frees or deletes a file changed on this PC. A file is only read (to send it), renamed by the agent without replacing anything, or told to Windows as in step after it was sent and only while it is still what was sent. Two guards stand for "never replaced by the CRM's new version": the worker's own check (ModifiedDataSize) and Windows' (VERIFY_IN_SYNC on a file marked not in sync).
- **Tests**: `up.test.ts` (13, pure), `host-up.test.ts` (a pretend worker backed by a real temp folder, the made-up CRM behind the real files service, a real sync log; after each: nothing deleted in the CRM; and the source census), `states.test.ts` (a pretend PowerShell: start, env, stdin, a helper that dies or hangs, the restart limit, idle, close), `control.test.ts`, `routes-cloud.test.ts`, `crmproxy-callsites.test.ts`. Live, opt-in (`SAD_CLOUD_LIVE=1`, Windows, scratch "agent drive" folders, the registry proved equal to its BEFORE snapshot; run the live files ONE AT A TIME: `--test-concurrency=1`): `up-live.test.ts` (files made, changed, renamed, moved, deleted by another program; the red x through the real helper; turning off with keep-files), `provider-live.test.ts` (settle only while unchanged, pending, renames and moves that never replace), `states.test.ts` (the real helper ends by itself when the process that started it is killed hard), `failure-live.test.ts` (what stays after turning off is plain and opens). The real Explorer look: C:/saw/cloud-folder-20261205/phase2/shots/Q1..Q5 (arrows while being written, ticks after sending, the red x, the orange clock, a rename followed).
- **Not in this phase**: the page (the switch, the card, Try again: Agent 5's), the left pane's label (F-421), replacing "This PC's folder" (his decision), the uninstall path, the short Windows 11 menu, a delete through the Recycle Bin from Explorer itself (tested: a delete by another program).

## F-420 fixes: what the review of phases 1 and 2 found, fixed (wt/cloud-fixes on wt/cloud-stack, 5 Dec 2026; the review: C:/saw/cloud-folder-20261205/OPUS-REVIEW-1.md)

Each fix has tests that fail without it and its guards broken on purpose (mutants: C:/saw/cloud-folder-20261205/fixes/mutant-list.mjs, results in its logs).

- **F1, a record of placeholders lost or not saved**: a pass saves what it DID after each batch of new placeholders (at most every 2 s) and in a `finally`; each update and removal fails alone. Placeholders without a record are taken back by the CRM id each carries, only at the very place the CRM puts that id (`up.ts adoptOwn`); one not asked of Windows this look is left out of plan(); a file only in the CRM is never kept beside as a "(conflict ...)" copy. A kept file's new version comes in the background (the update no longer waits for it), and its new record is taken at once.
- **F2, turning off**: the default keeps every file whose bytes are here (`CRM_CLOUD_OFF_MODE_DEFAULT`); removing copies removes only what `plan.ts removableCopies` names (came from the CRM, never sent from here, a recorded size and write time, still listed) and only while the file is still exactly that. The one button for a registration left behind keeps every file with bytes.
- **F3, files the CRM no longer lists**: with nothing of this PC's they go as before; otherwise they move into "Removed in CRM" (a plain file; a folder with what is in it), keep a record marked `removed`, and the write side never looks into that folder. Listed again: the CRM's file is placed anew.
- **F4**: "in step and nothing written here" is read on the very handle that replaces (exclusive), frees (exclusive) or removes (one CreateFileW handle, share none, removal by FileDispositionInfo) a file.
- **F5**: a download is served only while the CRM's current size and time are those of the version its placeholder was made from (`crmAt` on record); otherwise a plain failure at once and a pass soon.
- **F6**: the worker is never ended before it has answered (a timed-out stop, removal or start lets it go and ends it on its late answer); Explorer is told to redraw with SHCNF_FLUSHNOWAIT.
- **F7**: the folder is registered with SyncRootIdentity = the key's name; a folder is this copy's only by provider AND identity (Build and Dev never share one); nothing is undone or removed in another's; the control never acts on a record of another tag or provider.
- **G1**: Explorer's keys above ours that a registration made (HideDesktopIcons\NewStartPanel, Desktop\NameSpace) are deleted again while empty. **G2**: Windows forgets the folder before the folder goes. **G3**: a record `<provider>!*!<tag>` is written before Windows is asked. **G4**: never settled with a write time that is not on record. **G8**: a folder kept as Windows writes it; while served, a new place with someone else's files is refused before the folder in use is touched. **G9**: the folder used before may be used again (narrowed by fixes 2, R1: only with nothing but "Removed in CRM" and empty folders left in it). **G10**: `registry-snapshot.fake.ts` (never shipped). **G11**: `agent/scripts/gen-cloud-icons.mjs` (Dev only) makes the very bytes of the shipped icons (`icons.test.ts`). **G12**: "edit, then act at once" (`provider-live.test.ts`). **G13**: koffi's settings are per thread: proven with koffi loaded on the main thread first (`flood.test.ts`). **G15**: a retry of a file gone from the folder is forgotten. **G17**: a CRM file named like an editor's lock file is not a lock.
- **Not done**: G14 (a watch overflow loses Windows' pin flips), G16 (the close order of the sync log), and the review's G5-G7 (whole-folder scans per pass, a file read twice to hash and send, the PowerShell helper's command line that some antivirus programs dislike): see the final report of the fixes.


## F-420 fixes 2: what the second review found (C:/saw/cloud-folder-20261205/OPUS-REVIEW-2.md), fixed on 5a73e18

- **R1, off then on in the same folder**: the folder used before is no longer "ours". With files kept in it at turn-off (the default) and the record gone, each looked like a file of this PC at a CRM file's place and was sent up again. It is let through only when it holds nothing but "Removed in CRM" and empty folders (`control.ts onlyRemovedOrEmpty`); otherwise 'blocked', reasonCode 'not-empty', `CRM_CLOUD_REASONS.keptFilesLeft`.
- **R2, a turn-off still finishing**: a stop, a removal or a start that does not answer in time throws with `finishing` (its worker's end; `host.finishing()`). Until it has ended nothing new starts in the folder ('blocked'), the one button answers 409, and the status says `turningOff: true`, reasonCode 'turning-off', `CRM_CLOUD_REASONS.turningOff` (all additive); afterwards a folder turned on meanwhile starts by itself.
- **R3, a late start**: asked to stop (disconnect, registration kept) and ended only on that answer.
- **S1**: a file carrying a CRM id without a record, away from that id's place, is never sent up as a new file (`up.ts orphans`, `ORPHAN_REASON`). **S2**: a placeholder written here and taken back gets an unknown token (a newer CRM version makes a conflict, both kept). **S3**: a file only in the CRM that is kept, in use or not in step answers 'busy' and is tried at the next pass (never moved into "Removed in CRM"). **S4**: "remove copies" reads the CRM's list again at turn-off.
- **Live** (`control-live.test.ts`, `provider-live.test.ts`): the off-then-on cycle through the real control, the overlapping turn-off on real Windows (its background stop ended after about 30 ms here), and the worker's 'busy'.
- **Not built** (S5-S12): an old registration with an empty identity (none was ever made by a published build), parent keys in the Build-and-Dev order, retire's empty folders and silent retries, the turn-off log's count, the record written every 2 s during a large first fill, old setting files carrying 'remove-copies', the log line of a refusal for another copy's record. The mutant runner's note (S8) now names the failing test.


## F-420 fixes 3: the third read's section 2 (C:/saw/cloud-folder-20261205/OPUS-REVIEW-3.md), fixed on 1cfbade

- **N1**: once a worker left to finish has ended, a start is made only if one was asked for and refused meanwhile (`startWaits`); a failed or timed-out start is never started again by itself (it looped).
- **N2**: the worker's disconnect is ONE, shared by every stop that asks for it (`disconnecting ??=`); `stats.disconnects` counts it.
- **N3**: turning off while a worker of the folder still finishes starts no second worker; the record stays for the one button (which always keeps the files).
- **N4**: the words while it finishes say what to do if it never ends ("If this lasts more than a few minutes, restart the app."), and after a start that did not answer in time they say so (`CRM_CLOUD_REASONS.startFinishing`, status `finishingAfter: 'start'`; after a turn-off `finishingAfter: 'turn-off'` and `turningOff`).
- **N5, N6** (`control.ts blockingNames`, `foundText`, `SYSTEM_NAMES`): the folder this app used last is used again only with nothing but "Removed in CRM" (a real folder) and Windows' own hidden desktop.ini, Thumbs.db, .DS_Store in it (an empty folder blocks: one the CRM no longer has would be made again there). Any other folder may hold empty folders. When something blocks, the reason ends with what was found: " Found in it: "a", "b", "c" and N more." (at most three names, each cut at 60 characters, no control characters).
- **N9**: a file carrying an unrecorded CRM id at ANOTHER CRM file's place is left where it is (never made plain and sent up as a conflict copy), like a file only in the CRM.
- **Not built**: N7 (no note for a kept file only in the CRM whose CRM file was deleted: it stays "busy"), N8 (after a lost record a file changed here becomes a conflict copy even when the CRM's is unchanged: safe, one more CRM file), and S5-S7, S9-S12 as before.


## F-420 keep fix: "Always keep on this device" (the first real turn-on on the Server, 5 Dec 2026)

- **Seen**: on the Server, "Always keep" on a 6 KB file in the CRM Files folder stayed at the sync arrows for about 40 s before its tick (its pin was noted at 12:43:35 UTC, the file came at 12:44:17; the next one 1.6 s; the third 39 s). Cause: `pins.ts fromWindows` waited for the page's own bookkeeping (`pins-host.ts pin`: the mark, then `refresh()` = a look at the CRM's whole tree, `svc.pinTree()`) BEFORE it asked Windows for the file; and every later "Always keep" waited behind it (one change at a time).
- **Fixed**: the page's mark is made at once (the pins engine notes it before its first wait) and its look runs behind; the file is asked of Windows at once (live: here in 350 ms while the page's look was made to take 8 s). "Free up space" the same.
- **Never a silent spin**: at every pass every file Windows has as kept but whose bytes are not here is brought (also what the folder watch missed, G14 for keeping); one that cannot come is listed in the status `keeping` (name, folder, 'bringing' | 'failed', the download's own words) and tried again by itself (1 min, doubling to 30 min). It is in the status for the card (the page side is Agent 5's to show).
- **Not changed**: the pins engine's own copy ("a kept file is on this PC twice") and Windows' own sync arrows while a file comes.
- **Keep fix 2 (Agent 14's read, K1 and K2)**: a download of a kept file or folder (the worker's hydrate) is asked OUTSIDE the one-at-a-time chain of pin changes, so a new "Always keep" is asked at once even while earlier big downloads (the pass's batch of up to 20, or another person's "Always keep") go on; it is asked at most once at a time per path (a path at or under one going on is never asked again). Its call may take 10 min; past that it is SLOW, not failed: it stays "bringing" with "It is taking long to come ...", no error each minute, its late answer is still taken, and the timeout counts as a failure for the wait (1 min doubling to 30 min): only once that wait is over is a slow one let go and asked again. A free of a file whose download is still going waits for it, outside the chain. The worker's end lets every download go.
- **K3**: the page's mark of an unpin goes at once (the pins engine drops it before its first wait), so the page's next look cannot set it back; tested. **K4**: the `keeping` list is made at each pass (a download that ends changes the folder, which brings a pass within seconds).

## F-426: the Users folder in the CRM Files folder (Shubham, 5 Dec 2026: "Why don't I see the users folder in the CRM files, not in the Y but in the CRM files that you made in the left sidebar? ... Add users in the CRM files too please."; agent/crm-files/cloud-folder/users-part.ts, users-space.ts `tree`, service.ts `usersTree`)

- **Why it was missing**: the cloud folder was built from `svc.syncTree`, the tree "This PC's folder" reads, which by his F-408 decision carries no Users. The drive got its "Users" from `children('root')`.
- **Why his own space is written to** (his words, relayed by the Lead 5 Dec 23:00): "I cannot put it in Y because I need those files offline. If I put it in Y it will start uploading. It will not keep an offline copy. As soon as I put something in my file, I will make it offline so that it stays offline and it stays online but I don't have the option to do offline in the Explorer." So: a file dropped into his own Users folder goes up, stays here in step (the green tick), and "Always keep on this device" keeps it (the solid tick). (A read-only step, cae1240, came first and is superseded by this.)
- **The tree**: a separate one, `svc.usersTree()` (users-space.ts `tree`), placed beside syncTree's; `syncTree` and local-sync are not touched (a test proves syncTree, its layout and local-sync's plan are the same with the personal spaces on as with none). The same switch and feature detection as the drive's (crm-users-folder.off; only where the CRM has the personal spaces): `state` 'on' | 'off' | 'unknown'. Not the read-only "Disabled" view.
- **Rights**: the person's OWN space as the drive (a new file = users.recordNew, a changed file = a new VERSION, a folder, a rename, a move inside it). ANOTHER person's (an administrator sees everybody's) is READ ONLY here: a file made or changed in it stays on this PC with "This is another person's folder in Users: it is read only here, so it stays on this PC and is never sent.", a rename is put back, a delete comes back.
- **Delete = disable** (only in his own space, rights.remove): hidden in the CRM (PATCH .../disable, kept there, an administrator restores it), never removed; only once the delete has been still for the stable time, only the top of what was deleted, never while a placeholder carrying its id (or the id of anything in a deleted folder) is anywhere in the folder, never when the look missed a placeholder, never a changed copy the write side moved aside, never one the CRM itself moved. Meanwhile it is not made again. His own person folder (or Users) deleted: nothing is hidden, it all comes back. The CRM refusing: it comes back with its words.
- **Held, never lost**: what of Users could not be listed now (the CRM busy, one person's space, the first fill of a big organisation) keeps its records as they are (plan.ts `hold`); only 'off' lets it go as anything the CRM stops listing (two passes; what holds this PC's bytes into "Removed in CRM").
- **Bounded**: his own space asked at every pass, another person's every 5 minutes at most, at most 8 other people a pass (4 at once); the first fill of more people goes on at the next pass (3 s later). Measured on the fake CRM: see the commit.
- **Reads** through Google's Drive API as the drive's (a Locked file has no public link); a size the CRM does not have is learned from Drive in the background (such a file is placed once it is known).
- **"Always keep"** on a personal file or folder: kept by Windows alone (the Keep on this PC page does not list personal files, so nothing is noted there and Windows' mark is never put back); its bytes come (the keep fix), a new file in such a kept folder is kept too, and the status says so. The "Users" folder itself is a top folder (not kept as a whole).
- **Names**: legalWindowsName as everywhere; two people of one name are told apart by the END of their ids (personNames), two items of one name by the end of theirs (namesOf).

## F-420 restart fix: off then on in the same folder is never blocked by EMPTY folders (Agent 1's find on Shubham's Alter, 5 Dec 2026, 21:23 off / 21:25 on: blocked by "Found in it: "projects"" with no file anywhere in it; agent/crm-files/cloud-folder/control.ts, provider.ts)

- **Seen**: turned off (keep-files) with 2 files kept; he deleted them later; the folders around them stayed, all empty (projects\Conversations\...\Lead\<id>); turned on again in the same folder: "Waiting for you" (fixes 3 N5: in the folder used last, any folder but "Removed in CRM" blocked).
- **Turn-off** (provider.ts clear, host.ts stop): a folder the cloud folder made (one the host's own record placed: `ownDirs`) goes once nothing but Windows' own hidden files (desktop.ini, Thumbs.db, .DS_Store) is left in it, bottom up; those files are not counted as kept. A folder of the person's (not in the record) is never removed there, nor one holding any file or link; the folder itself only as before (after Windows forgot it, when empty). Windows' attributes cannot tell ours: on real Windows the worker did not see the reparse-point attribute on placeholder folders at turn-off (the first live run left every shell). The one button for a registration left behind has no record: there every empty folder goes, as before.
- **Start in the folder used last** (control.ts pruneEmptyChains, before the check): every chain at its top holding NOTHING (only folders and Windows' own hidden files, no link anywhere, at most 64 deep) is removed first, so it neither blocks nor is made again in the CRM (N5's reason). "Removed in CRM" and anything holding a file or a link stay; never in another folder (its empty folders are the person's, made ready), never while the folder's record says it is ours.
- **The words when real kept files block it**: "This folder still holds the files kept when the CRM Files folder was turned off: move them out of it (or choose another folder), then turn it on again. Found in it: "projects\Tower A\Plan.pdf"." The kept FILES (and links) are named as paths from the folder's top, at most 4 (then "and N more"); a long path keeps its end (the file's own name).

## F-335: Shubham Reminders: goal reminders on a page of their own (Akash's request relayed by the Lead on 24 Nov 2026: "we already have individual goals i want that to be in a reminder"; Shubham's: "Do not merge this in existing instead for Agentic, Memory and Reminders keep a seperator in UI what i am building add my name as prefix to it"; agentic/reminders.ts, shared/reminders.ts, shared/shubham-pages.ts, src/reminders/)

**F-459 (7 Dec 2026): the Shubham Reminders PAGE and the due-reminder toast (`RemindersHost`) are removed from the app on Shubham's word ("Please remove the Shubham Agentic, Shubham Memory, and Shubham Reminders. Those are all redundant things."); the address `/shubham-reminders` opens Agentic Platform. Nothing below is removed: the store, its `/reminders` routes and their tests stay as they are (the routes are now the owner's only: no Access row names them, and, since the review of F-459, the four policy rows in `agent/agentic/access.ts` are `OWNER` rows too, so the two layers agree). A reminder already stored stays stored and no longer shows.**

A person's own reminders about CRM goals: "tell me about this goal at this time", once, every day or every week. The CRM is not changed and is never called by this feature. CrewAI is not used or added (the request names it as a reference for the agent tasks and agent memory that come after).
- **Its own page, in its own group.** `/shubham-reminders`, "Shubham Reminders" (shared/shubham-pages.ts), after every ordinary page and set apart by a separator in every menu (DESIGN.md "Shubham group"). It is NOT a part of the Goals page, the Tasks page or the Memory page: the Goals page's menu and layout are as they were (a browser test walks the Goals page and finds no reminder item and no strip). Its Settings > Access row is `shubham-reminders` (Only me by default); the four routes below are that feature's (shared/access.ts ROUTES), and the path is an admin path with no list (chat-scope.ts).
- **What is stored.** The app's own file `reminders.json` (`<state>/agent/agentic/`, written whole to a temp name and renamed): `{ version: 1, people: { <CRM person id>: [ { id, goalId, at, anchor, repeat, createdAt, doneAt } ] } }`. Goal ids, times, the person's id: NEVER a title or any word of a goal (a test pins that no such key survives a read). A missing, odd or oversize file is "no reminders". At most 200 a person and 5000 in all. A reminder that was done a week ago is dropped on the next write.
- **Individual.** Every call is for the signed-in CRM person (`remindersPerson(r)` in index.ts: `humanOnly` first, then the session's person id; nothing from a body or a path ever names the person). A reminder id is looked up among that person's own reminders only, so another person's id is "no such reminder" (404), the same answer as an id that never existed. The owner, a second owner and a plain person are all the same here.
- **The four routes** (`GET/POST /agentic/reminders`, `PATCH/DELETE /agentic/reminders/:id`): policy SIGNED in `access.ts`. POST takes exactly `{ goalId, at, repeat?, id? }` (any other key is a 400); `at` is an ISO time WITH a zone, at most five minutes past and two years ahead; the same `id`, or the same open goal + time + repeat, answers the reminder already there (a retry adds nothing). PATCH takes one of `{ action: 'done' }`, `{ action: 'snooze', minutes }` (1 to 10080) or `{ at?, repeat? }`. Every refusal is a fixed sentence (`REMINDER_WHY_WORDS`) and a code `reminder-<why>`; none echoes the request.
- **No timer.** A reminder is `waiting` until its time, `due` from its time until it is dealt with, `done` (a once-only one). The hub's clock works the state out in every answer (`now` comes with the list), and a page that is open asks again every 30 seconds, when it comes back to the front, and after each change. A repeating reminder counts whole days or weeks from the time the person chose (the anchor), so snoozing one does not move tomorrow's; Done on it skips to the next time; a day missed is skipped, never replayed. No daylight-saving rule (the people of this app are in India).
- **Delivery, honestly.** In the app: the Reminders strip on the page and a toast, once per reminder per device, wherever the person is in the app (`RemindersHost`, mounted inside the sign-in gate; its toast opens the Shubham Reminders page). The app has no push to a closed phone or a closed browser (no web push is wired), so a reminder that comes due while the app is closed is shown the next time it is opened. A phone notification is a separate, later piece.
- **The goals the page shows** are read with the CRM door the Goals page uses (`fetchGoals`, `fetchMe`), on the person's own CRM sign-in, read only; a failure is one fixed sentence and the reminders still show.
- **Not in this feature:** the Assistant's own Goals tab has no Remind me item; the chats have no reminder tools; nothing reaches WhatsApp.
- Tests: `shared/reminders.test.ts` (the rules), `shared/shubham-pages.test.ts` (the group, the separator rule), `agent/agentic/reminders.test.ts` (the store: individual, caps, the file), `reminders-routes.test.ts` (the real route table and sign-in: refused callers, each person's own, the body cannot name the person, fixed sentences), `reminders-wire.test.ts` (one writer, the person from the session only, no CRM, no goal text, policy rows), `src/reminders/when.test.mjs` (the words and quick choices, in three zones), `src/reminders/reminders-wiring.test.mjs` (the page is its own: nothing of it in the Goals page, the menu order, the separator in each menu), and `src/reminders/reminders.browser.test.mjs` (a real Chrome at 360 and 1280: the separator in all four menu styles, the page, Add reminder, Done, Snooze, Change time, Remove and Undo, the toast once, a closed feature, the Goals page unchanged, nothing kept).

## F-336: Shubham Agentic: tasks for agents (Akash's request relayed by the Lead on 24 Nov 2026: "use Crew AI as a reference to build this for Agents task and memory building"; the Lead's list: "agent tasks (description, expected output, owner, dependencies, result, check step)"; Shubham's: a page of his own, "Shubham Agentic", set apart by a separator; agentic/agent-tasks.ts, shared/agent-tasks.ts, src/agent-tasks/)

**F-459 (7 Dec 2026): the Shubham Agentic PAGE is removed from the app on Shubham's word; the address `/shubham-agentic` opens Agentic Platform. Nothing below is removed: the task store, its routes and the agents' tools (`agent_task_create`, `agent_task_submit`, `agent_task_decide`, `agent_task_list`) work as before.**

CrewAI is a REFERENCE only (read: its quickstart, Tasks and Memory pages): its ideas are written here in TypeScript; CrewAI is not used and no Python runs. The mapping: CrewAI's Task has a description, an expected_output, an agent, a `context` (earlier tasks whose outputs feed it), an output and a guardrail that checks the output and sends the agent back with the reason, up to a number of tries. Here a task has `description`, `expectedOutput`, `owner` (an agent of a floor), `dependsOn` (the context: the results of the finished tasks it follows go into its brief, each cut at 1500 characters), `result`, and a `check` step: `human` (an owner accepts or sends back with a reason), `agent` (a named reviewer agent decides with agent_task_decide; never the owner itself) or `none`; a rejection goes back to the owner with the reason and the task is working again, until `maxAttempts` (3 by default, 1 to 5), then it is failed.
- **States** (shared/agent-tasks.ts, pure, tested): waiting (a task it follows is not done), ready, working, checking, done, failed, cancelled. `promote` makes a waiting task ready when everything it follows is done; a task whose dependency failed or was cancelled is `blockedBy` (derived, never stored); a loop is refused (`wouldCycle`); retry starts the tries again; an edit is only before it starts.
- **What is stored.** The app's own file `agent-tasks.json` (`<state>/agent/agentic/`, written whole to a temp name and renamed): the tasks' words, results, history of checks (the latest ten, each result cut at 2000), ids and times. A missing, odd or oversize file is "no tasks"; at most 500 tasks.
- **The routes** (`GET/POST /agentic/agent-tasks`, `PATCH/DELETE /agentic/agent-tasks/:id`): policy OWNER, and each handler asks `agentTasksPerson(r)` first: `humanOnly` (a chat's key and the open app are refused) and then an administrator (the first owner or a second one). A person cannot submit a result through the PATCH (that is the owner agent's tool). Every refusal is a fixed sentence and a code `agent-task-<why>`.
- **The agents' tools** (the owner's chats only: ADMIN_TOOLS, and NEEDS_SERVER): `agent_task_list` (the tasks that concern the calling agent: owned, to check, made by it; with a ready-to-follow `brief` for its own open ones), `agent_task_create` (an owner and a reviewer by name, "Floor / Agent" or an agent of its own floor), `agent_task_submit` (only the OWNER of the task) and `agent_task_decide` (only the named REVIEWER, only while it is being checked; both checks come before the store is called). While a spoken order holds a chat, the list is a read and the other three are refused (talk-latch.ts).
- **Sending the work.** When a task becomes ready (new, promoted, retried) and has an owner and `autoSend`, its brief ("[Task from the app: ...]": what to do, what the result must be, the results of what it follows, the last rejection's reason, how to hand in) is typed into the owner's chat with `chats.typeWhenReady(..., { holdForDraft: true })` (or `typeInto` on another PC): ONLY into a chat that is RUNNING, never over a draft; the task is `working` from then on and `sentAt` is kept. A rejection sends the brief again with the reason. A task submitted to a reviewer AGENT asks that agent's chat to check ("[Task to check, from the app: ...]"). A chat that is not running is not started: the task waits as ready, and the agent finds it with `agent_task_list`. The log line is a task id and nothing of its words. No model is called by the app.
- **Not in this feature:** no tries or tasks start a chat; no model runs in the app; no task reaches WhatsApp; the existing Tasks page, the task_add tools and Goals are not changed. Delivery is by typing into a chat, the way the heartbeat nudges one.
- Tests: `shared/agent-tasks.test.ts` (the rules, the brief, the file), `agent/agentic/agent-tasks.test.ts` (the store), `agent-tasks-routes.test.ts` (the real routes and sign-in, with fake chats: the brief typed into the owner's chat, a result handed in with the tool, a person's check, a rejection sent back with its reason and the tries running out, a chain, a reviewer AGENT, the owner/reviewer rules, tasks made by an agent), `agent-tasks-wire.test.ts` (8 source pins), `src/agent-tasks/agent-tasks.test.mjs` (words and groups, the page is its own), `src/agent-tasks/shubham-agentic.browser.test.mjs` (a real Chrome at 360 and 1280: the place after the separator, the groups, Send back with its exact PATCH, Try again, Cancel, Remove, Add task with its exact POST, the Tasks page unchanged, owners only).

## F-337: Shubham Memory: what the agents remember (Akash's request relayed by the Lead on 24 Nov 2026: "use Crew AI as a reference to build this for Agents task and memory building"; the Lead's list: "agent memory (working, lessons, people)" and "Memory from WhatsApp chats must respect assigned-chats-only access. Owners can view, edit and delete memory. Store no secrets."; Shubham's: a page of his own, "Shubham Memory"; agentic/agent-memory.ts, shared/agent-memory.ts, src/agent-memory/)

**F-459 (7 Dec 2026): the Shubham Memory PAGE is removed from the app on Shubham's word; the address `/shubham-memory` opens Agentic Platform. Nothing below is removed: the memory store, its routes and the agents' tools (`agent_memory_add`, `agent_memory_recall`) work as before.**

CrewAI is a REFERENCE only (read: its Memory and Tasks pages): one memory with a scope per agent, recall ranked by three signals, and a new memory that nearly repeats an old one updating it. They are written here in TypeScript; CrewAI is not used, no model and no embeddings run, no Python. WHAT THIS IS AMONG THE APP'S OTHER MEMORIES: the app already has the floors' shared memory (F-018), the memory layer (F-051), the agent notebooks (F-309) and the standalone memory (F-331/F-332, read only here). This is a FIFTH, deliberately separate store, for the three things the Lead named; it reads none of the others and none reads it. It is not injected into a chat's prompt: an agent calls `agent_memory_recall` when it wants it.
- **Three kinds.** `working` (what an agent holds for its job: private to that agent, forgotten after a week), `lessons` (what worked and did not, for every agent) and `people` (what is known about a person, for every agent; `about` names them). Each memory has its words (1000 characters), an importance 1 to 5, up to five tags, a source (an agent, an owner, a task that was sent back, or a WhatsApp chat) and times. At most 2000.
- **Recall: CrewAI's three signals** (`rank`): 0.5 how well the query's words match (a whole word 1, a word of four letters that a memory word starts with 0.5), 0.2 how recent (it halves every 2 days for working, 30 for lessons, 90 for people), 0.3 how important; with no query 0.4 recent and 0.6 important. A memory that matches nothing is left out of a search. Each result says why ("matches: reshma, upi", "recent", "important").
- **Consolidation.** A new memory that is 0.8 or more like an old one (words shared over words in all; same kind; for working the same agent; for people the same person) UPDATES it: the newer words, the higher importance, the tags of both, kept fresh. The search for a repeat is among what the writer can see, so an agent never updates, or learns of, another agent's working memory.
- **NO SECRETS** (the Lead's rule). Every text, person name and tag is checked with the SHAPES of shared/codebase-accounts.ts `whichSecret` (a "password: ..." written out, an API or GitHub or AWS or Slack key, a JWT, a private key, a login in an address, a bare run of 40 or more letters and digits); the bare words "password" or "token" in a sentence are fine. A refusal is the fixed sentence "That looks like a password or a key. Nothing was saved: ..." and never says what it found; nothing is written and nothing of the text is logged. The same rule runs on an owner's edit and AGAIN when the file is read, so a file made by hand cannot slip one in. A lesson from a rejected task whose reason looks like a secret is not made (the task is still sent back).
- **OWNERS view, edit and delete** (the Lead's rule): the four routes `GET/POST /agentic/agent-memory`, `PATCH/DELETE /agentic/agent-memory/:id`, policy OWNER, each handler asking `agentMemoryOwner(r)` first (`humanOnly`, then an administrator: the first owner or a second one). The agents have two tools only, `agent_memory_add` and `agent_memory_recall` (the owner's chats, ADMIN_TOOLS and NEEDS_SERVER); there is no tool to edit or delete (a pin says so). A tool's source is always the calling agent, a working memory is always its own, and arguments that name a source or another agent are not read. An owner cannot make a working memory from the page.
- **WHATSAPP memory: assigned chats only** (the Lead's rule). A memory whose source is a WhatsApp chat is seen only by an owner, or by a person that chat is ASSIGNED to (`canSee`, `ChatAccess`). THERE IS NO ASSIGNMENT YET (Phase 1 of the WhatsApp plan is parked, on the owner's word that the limit is on his firewall), so `chatAccess` defaults to "no" for everyone and nothing in the app supplies one (a pin says so): fail closed, owners only. NOTHING CREATES A WHATSAPP MEMORY YET either: no route or tool can name that source; the model, the filter and their tests are what exist, ready for the day the AI messaging phase writes one and the assignment gives `chatAccess` its answer. The page marks such a memory "Only owners see this until the chat is assigned to someone."
- **A task that is sent back leaves a lesson** (F-336 -> F-337): after a person rejects in the page, or a reviewer agent fails with agent_task_decide, `rememberRejection` makes the lesson "When asked to "<title>", the result was sent back: <reason>" (source: the check, with the task id; tag sent-back); a repeat of the same reason updates it. It never fails the task.
- **What is stored.** The app's own file `agent-memory.json` (`<state>/agent/agentic/`, written whole to a temp name and renamed). Working memory that has expired is dropped on the next write and never shown. A missing, odd or oversize file is "no memory". The log lines are an id and a kind only.
- **Not in this feature:** no embeddings or model; nothing injected into prompts; no WhatsApp ingestion; no memory visible to a person who is not an owner (the page and the routes are the owners').
- Tests: `shared/agent-memory.test.ts` (28: the rules, secrets, who sees what, recall, consolidation, the file), `agent/agentic/agent-memory.test.ts` (19: the store), `agent-memory-routes.test.ts` (28: the real routes and sign-in with fake chats: refused callers, the owners' round trip, a secret refused everywhere, the tools, a task sent back leaves a lesson), `agent-memory-wire.test.ts` (8 source pins), `src/agent-memory/agent-memory.test.mjs` (the words, the page is its own), `src/agent-memory/shubham-memory.browser.test.mjs` (a real Chrome at 360 and 1280: the group's order, the tabs, each kind of card, search with reasons, Add with its exact POST and the secret sentence, Edit with its exact PATCH, Delete asking first, the Memory page unchanged, owners only, nothing kept).
