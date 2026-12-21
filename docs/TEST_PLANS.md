# Testpläne für echte Integrationstests

Stand: 21.12.2026. Diese Tests laufen gegen echte Hardware und echte Dienste. Sie ersetzen nicht
die automatischen Tests (`node --test`), sondern prüfen, was Mocks und Software-Authenticatoren
nicht zeigen können.

Regeln für alle Pläne:

- **Kein Test mit Kosten ohne ausdrückliche Freigabe des Owners.** Die Freigabe nennt Anbieter,
  Obergrenze und Datum und steht im Protokoll unten.
- Nur an einem **Test-Repository** (z. B. `nordbriselabs/harness-sandbox`), nie an einem
  Produkt-Repository.
- Bei jeder Abbruchbedingung sofort stoppen: Aufgabe in der Zentrale abbrechen, Run in GitHub
  abbrechen, Zugang widerrufen, wenn er betroffen ist. Ergebnis ins Protokoll.
- Nach jedem bestandenen Test: `testedLive` in `lib/cloud/agents.mjs` bzw. der Abschnitt
  „Grenzen“ in `docs/WEBAUTHN_SECURITY.md` anpassen, mit Datum.

## 1. Beide YubiKeys (kostenlos)

Ziel: Beide vorhandenen YubiKeys bestehen die Yubico-Attestierung, jeder funktioniert allein,
PIN und Berührung sind Pflicht, fremde Authenticatoren werden abgelehnt.

Voraussetzung: Zentrale auf dem Server mit HTTPS und `NORDBRISE_PUBLIC_ORIGIN`,
`manager.attestationPolicy` = `yubico` (Standard), FIDO2-PIN auf beiden Keys gesetzt.

| # | Schritt | Erwartet |
|---|---|---|
| Y1 | Fingerprints in `docs/WEBAUTHN_SECURITY.md` mit https://developers.yubico.com/PKI/ vergleichen | alle gleich |
| Y2 | Key A registrieren; Browser-Frage „Marke und Modell anzeigen“ erlauben | angenommen; Reiter „Sicherheit“ zeigt „YubiKey (Yubico-Zertifikat geprüft)“ |
| Y3 | Key B registrieren | wie Y2; eigene Schlüssel-ID |
| Y4 | Abmelden, nur Key A stecken, anmelden | PIN-Abfrage, Berührung nötig, Anmeldung klappt |
| Y5 | Abmelden, nur Key B, anmelden | wie Y4 |
| Y6 | Bei der Anmeldung die PIN falsch eingeben | keine Anmeldung |
| Y7 | Key stecken, aber nicht berühren | Abbruch nach Zeitablauf, keine Anmeldung |
| Y8 | Registrierung mit „Marke und Modell“ **abgelehnt** | abgelehnt: „no hardware attestation“ |
| Y9 | Registrierung mit Passkey des Handys/Passwortmanagers | abgelehnt |
| Y10 | „Backup testen“ für A und B | beide bestanden, Eintrag im Audit |
| Y11 | `node bin/manager.mjs self-check` | „every active key is a verified YubiKey“: ok |
| Y12 | Alte (vor der Prüfung registrierte) Schlüssel widerrufen | danach Y4/Y5 erneut ok |
| Y13 | Recovery-Code-Weg einmal in Ruhe durchspielen (`docs/RECOVERY.md`) | Zugang mit Code, danach neue Keys nötig |

Abbruch: Y2 oder Y3 schlägt mit „not from Yubico“ fehl → **nicht** auf `any` umstellen.
Modell, Firmware und Fehlermeldung notieren; das ist ein Befund (fehlendes Zertifikat in der
Liste oder ein Fehler in der Prüfung). Alte Keys bleiben solange gültig.

## 2. Claude Code in GitHub Actions (Abo, kostenlos)

Ziel: Vorlage `nordbrise-claude.yml` läuft mit dem Abo-Token, schreibt nur auf den
Aufgaben-Branch und lehnt `.github/`-Änderungen ab.

Voraussetzung: `CLAUDE_CODE_OAUTH_TOKEN` als Secret im Test-Repository, **kein**
`ANTHROPIC_API_KEY` als Secret. Basis-Branch geschützt.

| # | Schritt | Erwartet |
|---|---|---|
| C1 | Aufgabe „README um einen Satz ergänzen“, Anbieter Claude in Actions | Freigabe nötig; Run startet; Branch `nordbrise/…` mit 1 Commit |
| C2 | Aufgabe, die eine Datei unter `.github/` ändern soll | Push-Job schlägt fehl, Branch ohne `.github/`-Änderung |
| C3 | Aufgabe abbrechen, während der Run läuft | Run „cancelled“, Status in der Zentrale passt |
| C4 | Logs, Änderungen, Artefakte in der Zentrale öffnen | sichtbar, kein Secret im Log |
| C5 | Anthropic Console prüfen | **keine** API-Nutzung im Zeitraum |

Kostenobergrenze: 0 €. Abbruch: jede API-Nutzung in C5, jeder Push außerhalb `nordbrise/…`.

## 3. Codex in GitHub Actions (OpenAI-API, kostenpflichtig)

Nur mit Freigabe. Ein ChatGPT-Abo deckt das **nicht** ab.

Voraussetzung: eigenes OpenAI-Projekt nur für diesen Test, **Ausgabenlimit 2 USD** im Projekt
gesetzt, `OPENAI_API_KEY` dieses Projekts als Secret im Test-Repository.

| # | Schritt | Erwartet |
|---|---|---|
| X1 | Aufgabe wie C1 mit Budget 1 USD | Branch mit Commit; Kosten im OpenAI-Dashboard < 1 USD |
| X2 | wie C2 | `.github/` abgelehnt |
| X3 | wie C3 | abgebrochen |

Kostenobergrenze: 2 USD (Projektlimit). Abbruch: Kosten > 1 USD nach X1, Run > 15 min,
unerwartete Netzwerk-/Schreibzugriffe im Log. Danach Schlüssel widerrufen.

## 4. Claude Managed Agents (Anthropic-API, kostenpflichtig)

Nur mit Freigabe.

Voraussetzung: eigener Workspace in der Anthropic Console mit **Ausgabenlimit 2 USD**, Agent und
Environment angelegt, fein-granularer GitHub-Token nur für das Test-Repository, Basis-Branch
geschützt.

| # | Schritt | Erwartet |
|---|---|---|
| M1 | Basis-Branch-Schutz kurz entfernen, Aufgabe anlegen | Zentrale startet nicht („base branch is not protected“); Schutz wieder an |
| M2 | Aufgabe wie C1, Budget 0,50 USD | Sitzung läuft, Branch mit Commit, PR legt die Zentrale an |
| M3 | Laufende Aufgabe abbrechen | `user.interrupt`, Status „cancelled“ |
| M4 | Kosten in der Console | ≤ 0,50 USD je Aufgabe |

Kostenobergrenze: 2 USD (Workspace-Limit), 0,50 USD je Aufgabe. Abbruch: Budget überschritten,
Push auf `main`, Token in Logs.

## 5. Protokoll: was wirklich getestet wurde

| Datum | Plan | Ergebnis | Kosten | Freigabe | Wer |
|---|---|---|---|---|---|
| 21.12.2026 | alle | **nicht durchgeführt** – nur automatische Tests mit Software-Authenticator, Test-CA und Mock-Servern | 0 € | – | Agent |
