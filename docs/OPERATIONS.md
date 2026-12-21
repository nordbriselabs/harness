# Betrieb: Backups, Updates, Überwachung, Kosten

Befehle mit `manager` laufen auf dem Server im Container:

```bash
cd /opt/nordbrise
alias nb='docker compose -f deploy/compose.yaml --env-file deploy/.env'
nb exec manager node bin/manager.mjs self-check
```

Lokal lässt du den `nb exec manager`-Teil weg.

## 1. Gesundheit und Neustart

| Was | Wie |
|---|---|
| Healthcheck | `GET /healthz`: Docker prüft alle 30 s. Caddy startet erst, wenn der Manager gesund ist. |
| Automatischer Neustart | Container `restart: unless-stopped`; Sandbox-Runner `Restart=always` (systemd). |
| Selbsttest | `node bin/manager.mjs self-check`: Origin, Hauptschlüssel, Rechte von Daten und Projekten, nicht root, Schema-Version, Sandbox, Schlüssel des Owners, Yubico-Prüfung aller Schlüssel, Alter des Backups. `node bin/runner.mjs self-test` (als `nordbrise`): bubblewrap, Projektordner, Verbindung. |
| Status | `nb ps`, `systemctl status nordbrise-sandbox-runner`, Reiter „Runner“ (letzter Puls). |
| Logs | `nb logs -f manager` und `nb logs -f caddy`; Audit-Log im Control Center, Reiter „Protokoll“. Die Logs enthalten keine Zugänge; sie werden geschwärzt. |

## 2. Grenzen gegen Missbrauch

- Caddy: Anfragen höchstens 1 MB.
- Manager:
  - 64 KiB je JSON-Anfrage;
  - je Sitzung 300 Anfragen/min, Chat 20/min, Provider-Prüfung 10/min;
  - Anmeldeversuche gedrosselt (`docs/WEBAUTHN_SECURITY.md`);
  - Runner-Anmeldung je Adresse gedrosselt.
- Agenten:
  - globale und projektbezogene Höchstzahl gleichzeitiger Aufgaben;
  - Budget und Höchstlaufzeit je Cloud-Aufgabe; Obergrenzen setzt nur der Owner, mit Schlüssel.

## 3. Backups

**Was gesichert wird:**

- der Zentralordner (`/srv/nordbrise/data/central`): Datensätze, Audit-Log, Einstellungen,
  Benutzer und öffentliche Schlüssel, verschlüsselte Zugänge;
- die Arbeitskopien unter `/srv/nordbrise/projects`.

**Was nicht gesichert wird:** der Hauptschlüssel (`/etc/nordbrise/master.key`). Er wird einmal
offline gesichert. Wer das Backup stiehlt, kann die gespeicherten Zugänge so nicht lesen.

### Manuell

```bash
nb exec manager node bin/manager.mjs backup --out /data/backups/central-$(date +%F).tar.gz
```

Die Datei liegt auf dem Host unter `/srv/nordbrise/data/backups/` (Rechte 0600).

### Nächtlich mit restic auf eine Hetzner Storage Box

1. Storage Box BX11 bestellen. SSH-Zugang aktivieren (Port 23) und den öffentlichen
   SSH-Schlüssel von root hinterlegen.
2. `/etc/nordbrise/restic.env` (0600, root) anlegen:

   ```
   RESTIC_REPOSITORY=sftp://uXXXXXX@uXXXXXX.your-storagebox.de:23/nordbrise
   RESTIC_PASSWORD_FILE=/etc/nordbrise/restic.pass
   ```

   restic verschlüsselt die Daten selbst. Das Passwort in `restic.pass` (0600) ebenfalls
   offline sichern.
3. Repository anlegen und den Timer einschalten:

   ```bash
   set -a; . /etc/nordbrise/restic.env; set +a; restic init
   cp /opt/nordbrise/deploy/systemd/nordbrise-backup.* /etc/systemd/system/
   systemctl daemon-reload && systemctl enable --now nordbrise-backup.timer
   ```

Aufbewahrung: 14 tägliche, 8 wöchentliche und 6 monatliche Stände.

Prüfen:

```bash
systemctl list-timers nordbrise-backup.timer
set -a; . /etc/nordbrise/restic.env; set +a; restic snapshots
```

Einmal im Monat einen Stand zur Probe in einen leeren Ordner zurückholen:

```bash
restic restore latest --target /tmp/probe
```

Zusätzlich laufen die Server-Backups von Hetzner (täglich, 7 Stände) als zweite Ebene.

## 4. Wiederherstellen

```bash
nb stop manager
nb run --rm manager node bin/manager.mjs restore /data/backups/central-JJJJ-MM-TT.tar.gz --confirm
nb up -d
```

`restore` geht in dieser Reihenfolge vor:

1. Das Archiv wird in einen neuen Ordner entpackt. Absolute Pfade und `..` werden abgelehnt.
2. Die Schema-Version wird geprüft. Ein Archiv einer neueren Version wird abgelehnt.
3. Erst dann wird der Ordner getauscht. Der vorige Stand bleibt als
   `central.before-restore-<Zeit>` daneben liegen.

Aus restic: zuerst `restic restore` in einen Ordner, dann wie oben.

**Projekte aus restic zurückholen.** Danach stimmen Besitzer und Rechte nicht mehr sicher; die
Trennung von Zentrale und Runner muss neu gesetzt werden (als root):

```bash
systemctl stop nordbrise-sandbox-runner
restic restore latest --target /root/restore --include /srv/nordbrise/projects --include /etc/nordbrise/runner-projects
rsync -a --delete /root/restore/srv/nordbrise/projects/ /srv/nordbrise/projects/
cp /root/restore/etc/nordbrise/runner-projects /etc/nordbrise/runner-projects && chown root:root /etc/nordbrise/runner-projects && chmod 0600 /etc/nordbrise/runner-projects
/opt/node22/bin/node /opt/nordbrise/deploy/isolation.mjs setup    # Besitzer/Rechte neu, Freigaben aus der Liste
/opt/node22/bin/node /opt/nordbrise/deploy/isolation.mjs status
systemctl start nordbrise-sandbox-runner                         # startet nur, wenn verify besteht
rm -rf /root/restore
```

Zuletzt `self-check` (Abschnitt 1) und einmal anmelden.

## 5. Updates und Migrationen

```bash
cd /opt/nordbrise
git fetch origin && git log --oneline HEAD..origin/main
git merge --ff-only origin/main
nb up -d --build
nb exec manager node bin/manager.mjs self-check
```

Beim Start prüft der Manager die Schema-Version des Zentralordners (`schema.json`):

- **Ältere Version:** Er sichert den Ordner als
  `central-before-schema-<n>-<Zeit>.tar.gz` daneben und migriert dann. Ein Beispiel ist
  1 → 2: Die alte Passphrasen-Datei wird entfernt, weil die Anmeldung jetzt WebAuthn ist.
- **Neuere Version** (Rückschritt im Code): Er startet nicht. Gehe dann auf den neueren Code
  zurück oder spiele das Backup von vor dem Update zurück.

Den Sandbox-Runner nach einem Update neu starten:

```bash
systemctl restart nordbrise-sandbox-runner
```

### Projekte für den Sandbox-Runner freigeben oder sperren

Der Runner liest und schreibt nur Projekte, die auf Dateiebene freigegeben sind
(`deploy/isolation.mjs`, als root). `setup` und `release` verweigern, solange ein Prozess mit
der uid des Runners läuft: Sie ändern einen Baum, in den der Runner geschrieben hat. Das
Werkzeug sperrt den Ordner, geht ihn über Datei-Deskriptoren durch (folgt keinem Symlink, auch
nicht in Zwischenpfaden), gibt die Arbeitsdateien dem Runner und `.git` dem Manager (nur lesbar
für den Runner) und öffnet den Ordner erst danach.

`revoke` sperrt sofort für neue Zugriffe; ein laufender Befehl wird damit nicht abgebrochen,
dafür den Runner neu starten. **Was der Runner gelesen hat, solange das Projekt freigegeben war,
gilt als offengelegt:** Er kann es in ein anderes freigegebenes Projekt kopiert haben. Hardlinks
dorthin meldet `verify`; Kopien kann keine Prüfung erkennen.

Dateien, die Programme im Runner mit Rechten 0600 anlegen (manche Editoren, Caches), kann der
Manager nicht lesen. Das ist kein Leck, kann aber seine Anzeige (z. B. `git status`) stören;
`setup` (Runner gestoppt) richtet die Rechte wieder.

```bash
N=/opt/node22/bin/node; I=/opt/nordbrise/deploy/isolation.mjs
systemctl stop nordbrise-sandbox-runner && $N $I release <projekt> && systemctl start nordbrise-sandbox-runner
$N $I revoke <projekt> && systemctl restart nordbrise-sandbox-runner
$N $I status
$N $I add <neues-projekt>    # leer und privat; dann hineinklonen und setup (Runner gestoppt)
```

Danach und nach jedem Update die tatsächlichen Rechte prüfen (`verify`, siehe
`CLOUD_DEPLOYMENT.md` Abschnitt 8). Jede Zeile `FAIL` ist ein Sicherheitsproblem.

### Umstellung von der gemeinsamen uid 10001 (Installationen vor dieser Version)

Früher liefen Manager und Runner beide als uid 10001; der Runner konnte damit den
Hauptschlüssel und die Daten der Zentrale lesen. Umstellen (als root):

```bash
systemctl stop nordbrise-sandbox-runner
groupmod -n nordbrise-manager nordbrise && usermod -l nordbrise-manager -d /nonexistent nordbrise
groupadd --system --gid 10002 nordbrise-runner
useradd --system --uid 10002 --gid 10002 --no-create-home --home-dir /var/lib/nordbrise-runner --shell /usr/sbin/nologin nordbrise-runner
groupadd --system --gid 10003 nordbrise-projects
chown -R 10002:10002 /var/lib/nordbrise-runner
cp /opt/nordbrise/deploy/systemd/nordbrise-sandbox-runner.service /etc/systemd/system/ && systemctl daemon-reload
/opt/node22/bin/node /opt/nordbrise/deploy/isolation.mjs setup
/opt/node22/bin/node /opt/nordbrise/deploy/isolation.mjs release <projekt>   # je Projekt des Runners
nb up -d --build && systemctl start nordbrise-sandbox-runner
```

Der alte Benutzer `nordbrise` heißt danach `nordbrise-manager` und ist nur noch die uid des
Containers.

**Hauptschlüssel erneuern.** Bis zur Umstellung konnte der Runner den Hauptschlüssel und die
verschlüsselten Zugänge lesen. Wer sicher gehen will (Pflicht, wenn dort je Code aus nicht
vertrauenswürdiger Quelle lief), erneuert beides. Ein neues Eintragen allein genügt nicht: Es
würde mit dem alten, womöglich bekannten Schlüssel verschlüsselt.

1. Im Control Center (Reiter **Cloud-Agenten**) alle gespeicherten Zugänge löschen und sie beim
   jeweiligen Anbieter widerrufen (GitHub-Token, API-Schlüssel).
2. Neuen Schlüssel erzeugen und die Zentrale neu starten:

   ```bash
   systemctl stop nordbrise-sandbox-runner && nb stop manager
   (umask 0277 && openssl rand -hex 32 > /etc/nordbrise/master.key.new) && mv /etc/nordbrise/master.key.new /etc/nordbrise/master.key
   chown root:10001 /etc/nordbrise/master.key && chmod 0440 /etc/nordbrise/master.key
   /opt/node22/bin/node /opt/nordbrise/deploy/isolation.mjs setup
   nb up -d manager && systemctl start nordbrise-sandbox-runner
   ```

3. Neue Zugänge beim Anbieter erzeugen und im Control Center eintragen. Die neue Offline-Kopie
   des Schlüssels ersetzt die alte. Alte Backups enthalten nur noch widerrufene Zugänge.

Betriebssystem: `unattended-upgrades` installiert Sicherheitsupdates. Für Kernel-Updates
gelegentlich neu starten. Docker-Images: `nb pull && nb up -d` (Caddy).

**WebAuthn-Bibliothek:** Dependabot sieht das eingecheckte Bundle nicht (ADR 0001). Bei jedem
Release von SimpleWebAuthn die Release-Notes prüfen. Bei Sicherheitsfixes:

```bash
node scripts/vendor-webauthn.mjs
```

Den Neubau als eigenen PR einreichen.

## 6. Zugänge und Schlüssel wechseln

- **Provider-Zugang / GitHub-Token:** Im Control Center neu setzen (Owner, mit Schlüssel). Den
  alten beim Anbieter widerrufen.
- **Hauptschlüssel wechseln:**
  1. Alle Zugänge im Control Center löschen.
  2. Eine neue Schlüsseldatei erzeugen und den Manager neu starten.
  3. Die Zugänge neu setzen.

  Eine automatische Neuverschlüsselung gibt es nicht. Die Zugänge sind wenige und kurz.
- **Runner:** Im Reiter „Runner“ widerrufen und neu registrieren. Seine Tokens sind sofort
  ungültig.

## 7. Laufende Kosten (Stand Dezember 2026, Hetzner-Preise inkl. MwSt., vor Bestellung prüfen)

| Posten | Monatlich |
|---|---|
| Hetzner Cloud CX23 (2 vCPU, 4 GB, 40 GB) | ca. 5,99 € |
| Server-Backups (+20 %) | ca. 1,20 € |
| IPv4-Adresse | im Preis enthalten bzw. laut aktueller Preisliste |
| Storage Box BX11 (1 TB) für restic | ca. 3,20 € |
| Domain | je nach Anbieter ca. 1 € |
| TLS (Let's Encrypt), Caddy, Docker, restic | 0 € |
| **Summe Infrastruktur** | **ca. 10–12 €** |

Modellkosten kommen nur hinzu, wenn abgerechnete Anbieter **ausdrücklich** eingeschaltet und
freigegeben werden: Managed Agents, Codex/Gemini in Actions, API-Provider der Art B. Diese
Kosten hängen von Budget und Nutzung ab und sind je Aufgabe gedeckelt. Ohne sie entstehen keine
weiteren Kosten:

- Claude in GitHub Actions mit Abo-Token;
- lokaler Runner mit dem eigenen Abo;
- öffentliche Repositories in Actions.
