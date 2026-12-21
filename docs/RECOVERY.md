# Notfallzugang (Recovery)

Grundsatz: Es gibt **keinen** Passwort-Reset und **keinen** E-Mail-Link, der die Pflicht zum
Hardware-Schlüssel umgeht. Für eine Wiederherstellung braucht man immer **Shell-Zugang zum
Server**. Diesen Zugang schützt ein SSH-Schlüssel, im äußersten Fall das Hetzner-Konto mit
eigener Zwei-Faktor-Anmeldung. In der Regel braucht man zusätzlich einen **Recovery-Code**.
Jeder Schritt steht im Audit-Log.

Auf dem Server stehen die Befehle unten hinter
`docker compose -f deploy/compose.yaml --env-file deploy/.env exec manager`.
Lokal laufen sie direkt im Harness-Ordner.

## Fall 1: Ein Schlüssel ist verloren oder defekt

1. Mit dem anderen Schlüssel anmelden.
2. Reiter „Sicherheit“ → den verlorenen Schlüssel **widerrufen** (mit dem vorhandenen Schlüssel
   bestätigen).
3. Einen neuen Ersatzschlüssel **registrieren** (wieder mit Bestätigung).
4. Mit „Testen“ prüfen, dass beide Schlüssel funktionieren.

Kein Eingriff am Server nötig.

## Fall 2: Beide Schlüssel weg, Recovery-Codes vorhanden

1. Auf dem Server:

   ```bash
   node bin/manager.mjs admin recovery-token --user "<Name>"
   ```

   Der Befehl gibt einen Link aus. Er ist **15 Minuten** gültig und nur einmal benutzbar; der
   Server speichert nur seinen Hash.
2. Den Link öffnen und **einen** Recovery-Code eingeben. Jeder Code gilt nur einmal.
3. Danach passiert automatisch:
   - **alle** Schlüssel der Person werden widerrufen;
   - **alle** ihre Sitzungen werden beendet;
   - die übrigen Recovery-Codes werden ungültig.
4. Neuen Haupt- und Backup-Schlüssel registrieren. Es erscheinen 10 neue Recovery-Codes.
5. Im Protokoll (`security.recovery.used`) prüfen, dass das wirklich du warst.

Ein falscher Code wird protokolliert (`security.recovery.failed`) und gedrosselt.

## Fall 3: Schlüssel und Recovery-Codes weg (Break-Glass)

Nur wenn wirklich nichts anderes geht:

```bash
node bin/manager.mjs admin recovery-token --user "<Name>" --break-glass
```

- Weiter wie in Fall 2, nur ohne Code. Der Shell-Zugang zum Server ist hier der Nachweis.
- Das Audit vermerkt `withCode: false`.
- Danach:
  - SSH-Schlüssel des Servers prüfen;
  - im Protokoll nachsehen, ob es seit dem Verlust ungewöhnliche Ereignisse gab;
  - bei Verdacht alle Zugänge (Provider-Schlüssel, GitHub-Token) im Control Center neu setzen
    und beim Anbieter widerrufen.

## Fall 4: Server verloren

1. Neuen Server nach `docs/CLOUD_DEPLOYMENT.md` aufsetzen.
2. Den **Hauptschlüssel** aus der Offline-Kopie nach `/etc/nordbrise/master.key` legen.
3. Backup zurückspielen (`docs/OPERATIONS.md`, Abschnitt „Wiederherstellen“). Benutzer,
   Schlüssel und Recovery-Codes sind darin enthalten. Die Anmeldung funktioniert wieder,
   sofern die Domain gleich bleibt.
4. Neue Domain: Die RP-ID ändert sich, und alte Schlüssel passen nicht mehr. Dann Fall 3 mit
   `--break-glass` ausführen und die Schlüssel neu registrieren.
5. Ohne Hauptschlüssel sind die gespeicherten Zugänge nicht lesbar. Sie werden im Control
   Center neu gesetzt; alles andere bleibt erhalten.

## Was es bewusst nicht gibt

- Kein „Passwort vergessen“ und kein E-Mail-Reset.
- Kein Admin, der einem anderen Admin still einen Schlüssel einträgt. Jede Person registriert
  ihre Schlüssel selbst über einen Einmal-Link.
- Kein Weg, die Schlüsselpflicht für eine Sitzung abzuschalten.

## Vorsorge (einmal erledigen)

- [ ] Haupt- und Backup-Schlüssel registriert und beide mit „Testen“ geprüft.
- [ ] Backup-Schlüssel an einem anderen Ort als der Hauptschlüssel.
- [ ] Recovery-Codes ausgedruckt oder im Passwortmanager, getrennt von den Schlüsseln.
- [ ] Hauptschlüssel des Servers (`/etc/nordbrise/master.key`) offline gesichert.
- [ ] SSH-Schlüssel für den Server gesichert. Hetzner-Konto mit Zwei-Faktor-Anmeldung.
