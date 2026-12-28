# ioBroker.tas-edp

ioBroker adapter for a colleague of the owner: ioBroker reports to a TAS-Link IV transmitter (TAS, Mönchengladbach) as if it
were a Vanderbilt SPC panel, over EDP v2 (TCP). The TAS-Link maps each SIA event to one of its inputs and transmits it.
The colleague wanted to trigger events (e.g. SMS) from ioBroker.

## Layout

- `lib/edp.js` – copy of ioBroker.spc-edp's (framing, checksum, AES-128-ECB, SIA parse; from spcedp by Ian Duffy, MIT).
- `lib/panel.js` – `EdpPanel` = the panel side (reverse of spc-edp's Session): TCP client, HELLO (8 random bytes) -> wait
  HELLO_ACK 10 s, POLL every pollMs (silent receiver -> reconnect), SIA events `E2[#panel|HHMMSSDDMMYYYY|code|zone|text||0]`
  queued (max 200), sent one by one, echo EVENT_ACK within 10 s, 3 tries, queue kept over reconnects; answers XML queries
  info / area_status / zone_status (zones = message zones, areas = message areas + names), unknown XML -> empty
  COMMAND_REPLY, area commands -> 0xFB; every request / unknown frame logged (info) and in `info.lastRequest`. Backoff 2…60 s.
- `main.js` – message table `messages` [{name, area, zone, code, restore, text}] -> `messages.<slug>.trigger` (button: code,
  restore after `pulseSec`), `.active` (switch, ack only after the TAS ack), `.lastSent`; `send` (JSON or "BA 5 Text").
- `test/` – `node --test`; `fake-tas.js` = spc-edp's EDP receiver (lib/session.js) as the TAS-Link.

## Facts from the TAS-Link IV handbook (2.tas.de/TLKS/Website/TAS-Link_IV_Handbuch.pdf, chapter 8.4)

- Licence "Systemschnittstelle VANDERBILT (SPC)" 94-27-1100002; SysConf: IP-GMA, GMA (SPC), identifier, TCP port; each
  "Meldungsgruppen-Bereich" -> at most one input; SPC firmware 3.7.1 - 3.19.9; Übertragungsarten: NSL only (VdS 2465-S2 /
  SecurIP; single detector texts only with SecurIP, format <Meldergruppe>_<Bereich>). Version history: EDP 1.8 categories,
  throttling ("signals the GMA whether reception is possible again" - mechanism unknown), >8 EDP codes per alarm fixed.
- Who opens the TCP connection is not stated explicitly; "TCP-Port, den Sie in der Zentrale konfiguriert haben" + EDP
  practice (panel dials the receiver) -> we connect to the TAS-Link.
- No other network interface to trigger events: ESPA (serial, licence, NSL only), Telnet/TCS only for programming.

## Status

- 0.1.0: built and tested only against the fake receiver; not yet with a real TAS-Link. First field step: install, watch the
  log ("receiver asked …", unknown frames) and `info.lastRequest`, check whether the TAS accepts HELLO, which SIA codes map to
  which Meldegruppe, and whether an input fed by the IP-GMA can send SMS. Advised the relay on a line input for pure SMS.

## Conventions

- UI texts and README in German, code and comments in English.
- Bump `version` in both `package.json` and `io-package.json` and add a `news` entry.
- Install on the ioBroker host: `iobroker url https://github.com/andreaslampl/ioBroker.tas-edp`.
- Run `npm test` before committing.
- Don't put IP addresses, keys or customer data of the colleague in the repository (use 192.168.1.x examples).
