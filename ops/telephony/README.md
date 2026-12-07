# Telephony sidecar

WABP's WhatsApp numbers are prepaid numbers on eSIM profiles, held on one removable eSIM card (a
9eSIM V3: up to 50 profiles) in a cellular modem on the host (a Quectel EG25-G on a USB adapter).
This sidecar drives that modem. It gives the console two things:

- **Registration codes.** When the console registers a number on the primary device (number-only
  onboarding), it takes a lease on the number first. The sidecar makes that number's profile the
  active one, and hands WhatsApp's SMS code to the console once it arrives. Nobody has to read it
  off a phone.
- **Retention.** Prepaid numbers lapse without activity, and a lapsed number can be reissued to
  someone else, who could then take the WhatsApp account. The sidecar visits every profile, reads
  its balance, and runs whatever its carrier counts as activity before the carrier's window ends.
  It warns before a top-up is due.

It is a standalone service (`release: sidecar`), released without restarting the console or a
bot. It holds no database URL, bot secret or WhatsApp session. It answers only on its Unix socket.
It reaches the network only for the card's SM-DP+ servers (profile downloads).

**One profile at a time.** The EG25-G has one SIM interface, so only one profile is active at a
time. An SMS to an inactive number waits at the carrier's SMS centre (typically for hours to days)
and arrives when that profile is next active. Everything that needs a number reachable therefore
runs as a task on one queue, by priority:
1. registration lease;
2. an operator's check (a USSD test);
3. a card change or a profile download;
4. a retention visit;
5. returning to the home profile after a minute idle.

A retention visit, or the switch back to the home profile, yields to anything more urgent.

## Carrier rules are data

What keeps a prepaid number alive differs per carrier and plan, and carriers change it. **Nothing
in the code knows a carrier.**
- Every number of days, event, USSD code and pattern is a carrier rule in the sidecar's state.
- Operators edit rules in the console (Telephony ▸ Carriers) or with `PUT /carriers/:id`, with no
  release and no restart.
- Any carrier can be added. Each profile names its carrier, and may override any field.

The image ships seed rules (`carriers.seed.json`), marked `unconfirmed` with their source:
- `uzo`: a paid call every 120 days;
- `lyca`: 60 days of inactivity.

Both come from third-party pages read 2026-12-07; confirm them with the carrier. A seed is added when
missing, and follows the image while nobody has edited it. A rule an operator edited is never
overwritten.

A rule says (schema `carrierRuleBodySchema` in `packages/telephony-protocol`):

| Field | Meaning |
| --- | --- |
| `inactivityDays`, `marginDays` | The carrier's window, and how many days before its end to act. |
| `visitEveryDays` | Every profile is enabled at least this often: queued SMS arrive and the balance is read. |
| `qualifyingEvents` | In order, until one is proved. `call`, `sms`, `ussd`, `data` (a ping through the modem's own IP stack, never the host's network), or `topup` (passive: a balance that went up counts). |
| `call`, `sms`, `data` | Each event's settings. A target is `number`, `next-profile` (the card's next number) or `configured-default` (`TELEPHONY_RETENTION_TARGET`, an answering number). |
| `ussd` | The balance code, and patterns for the amount (group `amount`) and validity date (group `date`). Optional: a code that shows the profile's own number. |
| `chargeSms` | The carrier's own senders and a pattern, to recognise its charge or expiry SMS. |
| `proof` | `balance-drop` (the balance went down across the event), `charge-sms` (a carrier SMS within 90 s), `event-completed` (the call stayed connected long enough, the SMS got a reference, the USSD a reply, the ping an answer), or `none` (runs the event and warns that nothing proves it counted). |
| `lowBalance`, `topUp` | When to warn about the balance, and for plans that need a recharge, how often (the sidecar cannot top up: it reminds). |

A failed try is retried after a day. A second failure, or a failure close to the end of the window,
is `critical`.

## API

HTTP over `/run/wabp-telephony/telephony.sock`; schemas in `packages/telephony-protocol` (protocol 1).

| Route | Purpose |
| --- | --- |
| `GET /health` | The process answers (container health check; never touches the modem). |
| `GET /hello` | Modem (present, model, firmware, SIM, network), card, active profile, what holds the modem. |
| `GET /carriers`, `PUT /carriers/:id`, `DELETE /carriers/:id` | Carrier rules. PUT takes `{rule, updatedBy}` and is validated as a whole. A rule a profile uses cannot be deleted. |
| `GET /profiles` | Profiles with their number, carrier, balance, validity and retention schedule. Never a whole ICCID. |
| `PATCH /profiles/:id` | `{number?, carrier?, nickname?, overrides?, home?, updatedBy}`. |
| `POST /profiles/:id/ussd` | `{code}`: sends a USSD code from that profile and shows the reply, with what the patterns read. |
| `POST /profiles/:id/delete` | `{iccidTail, updatedBy}`: deletes the profile from the card. This cannot be undone. |
| `POST /profiles/downloads`, `GET /profiles/downloads/:id` | `{activationCode, confirmationCode?, number?, carrier?, nickname?, updatedBy}`: downloads a profile (the carrier's `LPA:1$…` QR code). |
| `POST /leases`, `GET /leases/:id`, `DELETE /leases/:id` | `{number, purpose: registration \| check, ttlMs?}`: makes the number reachable. States: queued, switching, attaching, ready, then released, expired or failed. |
| `GET /leases/:id/code` | The WhatsApp code that reached the number during a registration lease, handed out once. |
| `GET /messages`, `GET /calls` | Recent SMS (WhatsApp codes masked) and calls, newest first; `?profileId=&limit=`. |
| `GET /events?since=` | Events by sequence number: unsolicited-code, retention-done/failed/unproven, balance-low, top-up-due, expiry-near, top-up-seen, profile-added, modem-missing/back, card-missing. |
| `POST /retention/:id/run` | `{force}`: queues a visit now; `force` runs the qualifying events even when not due. |

**Unsolicited codes.** A WhatsApp code that reaches a number while no registration lease runs
raises a `critical` event: someone may be trying to register that number elsewhere.

**Privacy.**
- Numbers travel in bodies, never in paths.
- The journal (`journal.log` in the state volume, rotated at 5 MB) redacts numbers and never holds an SMS body.
- Codes live only in memory, on their lease, until collected once. Stored SMS have them masked.
- Activation codes are never logged or echoed. Invalid requests are refused without echoing their input.

## Modem

AT commands go over the modem's interface 02 (`/dev/wabp-modem/at`). lpac reaches the card through
QMI (`/dev/wabp-modem/qmi`, `TELEPHONY_APDU=qmi`); `TELEPHONY_APDU=at` is the fallback (`AT+CCHO`/`AT+CGLA`).
- SMS use PDU mode, stored in the modem (`AT+CPMS="ME"`). They are read, filed under the active
  profile, then deleted. Each profile's messages are read before switching away from it.
- A profile switch: lpac enables the profile. If the modem has not picked up the card's refresh within
  `simTimeoutMs`, a radio off/on (`AT+CFUN=0`/`1`) makes it. The sidecar then checks that the ICCID
  matches and waits for the network to register the profile.
- **Never `AT+CFUN=1,1`.** It resets the module, which leaves and re-enters USB, and the container
  loses its device nodes.
- Portugal has switched 3G off, and 2G stays for voice and SMS. The modem scans automatically
  (`AT+QCFG="nwscanmode",0`), so SMS arrive over LTE (SGs) or GSM.

## Host install (once the hardware is here)

1. `groupadd --system wabp-modem`, then install `host/70-wabp-modem.rules` into `/etc/udev/rules.d/`
   and run `udevadm control --reload`. Do this **before** plugging the modem in: host ModemManager
   is active and would otherwise grab it.
2. Plug the modem (USB adapter with its own 5 V supply: 2G bursts draw ~2 A) into a USB 2 port.
   Check `/dev/wabp-modem/{at,qmi}`, and that `mmcli -L` does not list it.
3. The WABP release that adds `telephony-ipc` comes first (it creates
   `whatsapp-bot-platform_telephony-ipc`). Telephony stays off in the console until a release sets
   `WABP_TELEPHONY_SOCKET: /run/wabp-telephony/telephony.sock` in `docker-compose.production.yml`
   (the release manifest allows only that path, with the volume). Make that release once the sidecar answers.
4. Copy `compose.yaml` to `/etc/topomare/wabp/telephony/` and `topomare-wabp-telephony.service` to
   `/etc/systemd/system/`. Write `/etc/topomare/wabp/telephony.env` (root, 0600) with
   `TELEPHONY_IMAGE`, `TELEPHONY_REVISION`, `TELEPHONY_MODEM_GID` and `TELEPHONY_RETENTION_TARGET`.
   Then `systemctl daemon-reload && systemctl enable topomare-wabp-telephony`.

## Build and test

```sh
cd ops/telephony && npm ci && npm run typecheck && npm test && npm run bundle
docker build -f ops/telephony/Dockerfile .    # from the repository root; on the host only via topomare-guarded-build
```

The tests drive the real service through its socket. A scripted modem stands in for the EG25-G (`packages/telephony/test/fakes.ts`, shared with the console's tests: SIM refresh,
registration, the SMS store, USSD, calls), with a fake card beside it. PDU decoding is checked against
the published SMS-DELIVER and SMS-SUBMIT examples.
