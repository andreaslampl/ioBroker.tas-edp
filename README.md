# ioBroker.tas-edp

Meldungen aus ioBroker an ein **TAS-Link IV** Übertragungsgerät schicken. ioBroker meldet sich dabei über
**EDP** (TCP) wie eine **Vanderbilt SPC** Einbruchmeldezentrale. Die TAS-Link ordnet jede Meldung einem
ihrer Eingänge zu und überträgt sie, als käme sie von einer echten Zentrale.

> **Versuchsstand:** Gebaut nach dem TAS-Link-IV-Handbuch (Kapitel 8.4 „Vanderbilt SPC“) und dem
> EDP-Protokoll, das unser Adapter ioBroker.spc-edp schon spricht. **Mit einer echten TAS-Link noch
> nicht getestet.** Was die TAS-Link zusätzlich erwartet, steht nicht im Handbuch – der Adapter schreibt
> jede Anfrage der TAS-Link ins Log und in `info.lastRequest`.

## Voraussetzungen an der TAS-Link

- Lizenz **„Systemschnittstelle VANDERBILT (SPC)“** (TAS-Artikel 94-27-1100002).
- In **SysConf**: Kontrollkästchen **IP-GMA**, Eintrag **GMA (SPC)**, Bezeichner, **TCP-Port**.
- Die Meldegruppen/Bereiche den Eingängen der TAS-Link zuweisen.
- Laut Handbuch gehen Meldungen dieser Schnittstelle **an die Leitstelle (NSL)**. Ob sie über den
  zugeordneten Eingang auch als SMS / Voice / E-Mail gehen, ist offen – bitte am Gerät ausprobieren.
  Für reine SMS ist ein Relais von ioBroker auf einen Linieneingang der sichere Weg.
- Das Netzwerk muss TCP vom ioBroker zur TAS-Link auf diesem Port erlauben. TAS empfiehlt für
  IP-GMAs eine direkte Verbindung statt über das bestehende Netzwerk.

## Einstellungen

| Feld | Bedeutung |
| --- | --- |
| IP-Adresse / TCP-Port | TAS-Link und der Port aus SysConf (IP-GMA) |
| Zentralen-ID / Empfänger-ID | EDP-IDs (Standard 1000 / 1001 wie bei der SPC) |
| EDP-Verschlüsselung | nur wenn die TAS-Link es so erwartet; 32 Hex-Zeichen |
| Typ / Variante / Firmware / Seriennummer | so meldet sich ioBroker auf die Frage „info“ (TAS erwartet SPC-Firmware 3.7 bis 3.19) |
| Meldungen | Name, Bereich, Zone, SIA-Code, Rückstell-Code, Text |
| Rückstellung nach Auslösen | Sekunden bis zum Rückstell-Code beim Knopf „Auslösen“ |

Übliche SIA-Codes: `BA`/`BR` Einbruch, `PA`/`PR` Überfall, `FA`/`FR` Feuer, `TA`/`TR` Sabotage,
`UA`/`UR` unbekannter Alarm, `YT`/`YR` Störung. Welche Codes die TAS-Link welcher Meldegruppe zuordnet,
legt sie selbst fest.

## Datenpunkte

| Datenpunkt | Bedeutung |
| --- | --- |
| `messages.<name>.trigger` | Knopf: Meldung senden, nach der eingestellten Zeit die Rückstellung |
| `messages.<name>.active` | Schalter: true = Meldung, false = Rückstellung (erst nach Bestätigung der TAS-Link ack) |
| `messages.<name>.lastSent` | Zeit und Code der letzten von der TAS-Link bestätigten Meldung |
| `send` | direkt senden: `{"code":"BA","zone":5,"text":"Test"}` oder `BA 5 Test` |
| `info.connection` | TAS-Link hat die Verbindung angenommen |
| `info.lastSent` / `info.lastError` | letzte bestätigte Meldung / letzter Fehler |
| `info.lastRequest` | was die TAS-Link zuletzt gefragt hat (Diagnose) |

Meldungen, die während einer Verbindungsunterbrechung ausgelöst werden, warten und gehen nach dem
Wiederverbinden raus (je Meldung 3 Versuche mit je 10 s Wartezeit auf die Bestätigung).

## Installation

```
iobroker url https://github.com/andreaslampl/ioBroker.tas-edp
```

## Lizenz

MIT. Das EDP-Protokoll (Rahmen, Prüfsumme, Verschlüsselung) stammt aus spcedp von Ian Duffy (MIT),
siehe LICENSE.
