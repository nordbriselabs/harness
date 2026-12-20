# Installation auf einem Hetzner-VPS

Ziel: Die Zentrale läuft rund um die Uhr auf einem kleinen VPS ohne GPU. Cloud-Aufgaben laufen
auch, wenn der eigene PC aus ist. Der Cloud-Betrieb ist **optional**: Ohne diese Installation
läuft alles wie bisher lokal unter `http://localhost:4780`.

Kosten: siehe `docs/OPERATIONS.md`, Abschnitt „Laufende Kosten“ (ungefähr 10–12 € im Monat).

## 1. Was installiert wird

| Teil | Wie | Rechte |
|---|---|---|
| Caddy | Container `caddy:2`, Ports 80/443 | nur `NET_BIND_SERVICE` |
| Zentrale (Manager) | Container aus `deploy/Dockerfile` | uid 10001, Root-Dateisystem nur lesbar, keine Capabilities, `no-new-privileges`, 1 GB RAM, 256 Prozesse |
| Sandbox-Runner | systemd-Dienst auf dem Host (`deploy/systemd/nordbrise-sandbox-runner.service`) | Benutzer `nordbrise` (uid 10001), führt Befehle in bubblewrap aus |
| Backups | systemd-Timer + restic auf eine Hetzner Storage Box | root |

Der Sandbox-Runner ist bewusst **kein** Container. bubblewrap braucht User-Namespaces, und die
gibt es in einem Container nur mit gelockerten Docker-Rechten. Der Runner läuft deshalb als
unprivilegierter Benutzer auf dem Host und erreicht die Zentrale nur über `127.0.0.1:4780`.

## 2. Server anlegen

1. In der Hetzner Console einen **CX23** anlegen (2 vCPU, 4 GB RAM, 40 GB SSD).
   - Image: **Debian 13**. Ubuntu 24.04 geht auch, braucht aber Schritt 4b.
   - Nur SSH-Schlüssel, kein Passwort.
   - Backups des Servers einschalten (+20 %).
2. Hetzner-Firewall anlegen: eingehend nur 22/tcp (am besten nur von der eigenen IP), 80/tcp,
   443/tcp und 443/udp.
3. DNS: einen A-Eintrag (und AAAA) für die eigene Domain, z. B. `nb.example.org`, auf die
   Server-IP setzen.

## 3. Grundeinrichtung (als root)

```bash
apt-get update && apt-get -y upgrade
apt-get install -y bubblewrap git restic unattended-upgrades curl ca-certificates
```

Docker Engine mit dem Compose-Plugin nach der offiziellen Anleitung installieren
(docs.docker.com → Engine → Install → Debian bzw. Ubuntu). Benötigt werden die Pakete
`docker-ce` und `docker-compose-plugin`. Kontrolle: `docker compose version`.

```bash
groupadd --system --gid 10001 nordbrise
useradd --system --uid 10001 --gid 10001 --home-dir /var/lib/nordbrise-runner --create-home --shell /usr/sbin/nologin nordbrise
install -d -o 10001 -g 10001 -m 0700 /srv/nordbrise/data /srv/nordbrise/projects /var/lib/nordbrise-runner
```

SSH härten: in `/etc/ssh/sshd_config` die Werte `PasswordAuthentication no` und
`PermitRootLogin prohibit-password` setzen, dann `systemctl reload ssh`.

## 4. Node 22 für den Sandbox-Runner

Der Runner braucht Node 22 auf dem Host. Er liegt unter `/opt/node22` und wird der Sandbox
nur lesbar mitgegeben:

```bash
cd /tmp
curl -fsSLO https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt
```

Aus `SHASUMS256.txt` den Dateinamen von `node-v22.*-linux-x64.tar.xz` ablesen, die Datei laden
und prüfen:

```bash
curl -fsSLO https://nodejs.org/dist/latest-v22.x/node-v22.X.Y-linux-x64.tar.xz
grep linux-x64.tar.xz SHASUMS256.txt | sha256sum -c -
mkdir -p /opt/node22 && tar -xJf node-v22.X.Y-linux-x64.tar.xz -C /opt/node22 --strip-components=1
```

### 4b. Nur Ubuntu 24.04: User-Namespaces für bubblewrap

Ubuntu 24.04 sperrt unprivilegierte User-Namespaces über AppArmor. Prüfen:

```bash
sudo -u nordbrise bwrap --unshare-all --ro-bind / / true && echo ok
```

Kommt „setting up uid map: Permission denied“, gib bubblewrap ein AppArmor-Profil mit
`userns`. Datei `/etc/apparmor.d/bwrap-nordbrise`:

```
abi <abi/4.0>,
include <tunables/global>
profile bwrap-nordbrise /usr/bin/bwrap flags=(unconfined) {
  userns,
}
```

Dann `apparmor_parser -r /etc/apparmor.d/bwrap-nordbrise`. Dadurch darf jedes Programm über
bwrap Namespaces anlegen. Unter Debian ist das ohnehin erlaubt.

## 5. Code und Hauptschlüssel

```bash
git clone https://github.com/nordbriselabs/harness /opt/nordbrise
install -d -m 0750 -o root -g 10001 /etc/nordbrise
openssl rand -hex 32 > /etc/nordbrise/master.key
chown root:10001 /etc/nordbrise/master.key && chmod 0640 /etc/nordbrise/master.key
```

Der **Hauptschlüssel** verschlüsselt alle gespeicherten Zugänge (Provider-Schlüssel,
GitHub-Token). Er liegt außerhalb der Daten und ist **nicht** im Backup. Bewahre eine Kopie
offline auf, z. B. ausgedruckt oder im Passwortmanager. Ohne ihn sind gesicherte Zugänge nach
einem Restore verloren und müssen neu eingegeben werden.

```bash
cp /opt/nordbrise/deploy/.env.example /opt/nordbrise/deploy/.env
```

In `/opt/nordbrise/deploy/.env` die eigene Domain eintragen. Sie enthält keine Geheimnisse.

## 6. Starten

```bash
cd /opt/nordbrise
docker compose -f deploy/compose.yaml --env-file deploy/.env up -d --build
docker compose -f deploy/compose.yaml --env-file deploy/.env ps
```

Caddy holt das TLS-Zertifikat selbst (Let's Encrypt). Prüfen:

```bash
curl -fsS https://nb.example.org/healthz
```

## 7. Owner und Hardware-Schlüssel

```bash
docker compose -f deploy/compose.yaml --env-file deploy/.env exec manager node bin/manager.mjs admin init --name "Dein Name"
```

Der Befehl gibt einen Einrichtungslink aus (30 Minuten gültig, nur einmal benutzbar). Öffne ihn
im Browser und registriere:

1. den Hauptschlüssel (YubiKey mit PIN, Berührung),
2. den Backup-Schlüssel (zweiter YubiKey),
3. die 10 Recovery-Codes, die genau einmal angezeigt werden. Sie gehören offline an einen
   sicheren Ort, getrennt vom Backup-Schlüssel.

Danach meldest du dich nur noch mit einem der Schlüssel an. Eine Passwort-Anmeldung gibt es nicht.

```bash
docker compose -f deploy/compose.yaml --env-file deploy/.env exec manager node bin/manager.mjs self-check
```

`self-check` prüft Origin, Hauptschlüssel, Schema, Sandbox und Schlüssel des Owners.

## 8. Sandbox-Runner verbinden

1. Im Control Center: Reiter **Runner** → „Runner anlegen“ → Art **Sandbox (auf dem Server)**,
   die Projekte auswählen, mit dem Schlüssel bestätigen. Die Oberfläche zeigt einen
   Registrierungsbefehl mit Einmal-Token (30 Minuten gültig).
2. Auf dem Host ausführen. Wichtig: `--url http://127.0.0.1:4780` statt der öffentlichen Adresse,
   damit der Runner nicht über das Internet geht:

```bash
cd /opt/nordbrise
sudo -u nordbrise NORDBRISE_RUNNER_DIR=/var/lib/nordbrise-runner /opt/node22/bin/node bin/runner.mjs register --url http://127.0.0.1:4780 --runner rn_… --token …
sudo -u nordbrise NORDBRISE_RUNNER_DIR=/var/lib/nordbrise-runner /opt/node22/bin/node bin/runner.mjs projects-root /srv/nordbrise/projects
sudo -u nordbrise NORDBRISE_RUNNER_DIR=/var/lib/nordbrise-runner /opt/node22/bin/node bin/runner.mjs toolchain /opt/node22
sudo -u nordbrise NORDBRISE_RUNNER_DIR=/var/lib/nordbrise-runner /opt/node22/bin/node bin/runner.mjs self-test
```

3. Den Dienst einrichten:

```bash
cp /opt/nordbrise/deploy/systemd/nordbrise-sandbox-runner.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now nordbrise-sandbox-runner
```

Der Manager-Container hat `NORDBRISE_SANDBOX=runner` gesetzt. Befehle von Spezialisten laufen
damit nur im Sandbox-Runner. Ist keiner verbunden, werden sie verweigert und nicht etwa auf dem
Server ausgeführt.

Projekte, die auf dem Server bearbeitet werden, liegen unter `/srv/nordbrise/projects/<name>`
(im Container unter demselben Pfad). Der Manager erzwingt das: Im Server-Modus nimmt er nur
Pfade innerhalb von `NORDBRISE_PROJECTS_ROOT` an (in `compose.yaml` gesetzt). Systemordner wie
`/etc`, `/run`, `/proc` sind nie erlaubt. Die Registrierung eines Projekts gibt nie Zugriff auf
andere Ordner.

## 9. Cloud-Agenten einschalten (optional)

Im Reiter **Cloud-Agenten** (Owner, mit Schlüssel):

1. Zugänge setzen, z. B. `github_token`: ein fein-granularer GitHub-Token nur für die nötigen
   Repositories. Rechte: Contents read/write, Pull requests read/write, Actions read/write.
2. „eingeschaltet“ anhaken, Obergrenze je Aufgabe und Höchstlaufzeit festlegen.
3. In jedem Projekt-Repository den Standard-Branch schützen: Settings → Rules → Ruleset mit
   „Require a pull request before merging“. Für Managed Agents ist das Pflicht; die Zentrale
   startet sonst nicht. Für alle anderen Wege ist es dringend empfohlen.
4. Für GitHub Actions: die passende Vorlage aus `deploy/workflow-templates/` nach
   `.github/workflows/` des **Projekt**-Repositorys kopieren. Den Anbieter-Zugang dort als
   GitHub-Secret anlegen:
   - Claude mit Abo: `CLAUDE_CODE_OAUTH_TOKEN`, erzeugt mit `claude setup-token` auf dem eigenen
     Rechner;
   - sonst den API-Schlüssel des Anbieters.

   Die Zentrale sieht diese Secrets nie.

Einzelheiten je Anbieter: `docs/PROVIDER_INTEGRATIONS.md`.

## 10. Backups einrichten

Siehe `docs/OPERATIONS.md`, Abschnitt „Backups“.

## 11. Lokaler Betrieb bleibt

Ohne `NORDBRISE_PUBLIC_ORIGIN` startet `node bin/manager.mjs serve` wie bisher nur auf
`127.0.0.1`. WebAuthn nutzt dann die RP-ID `localhost`; Browser erlauben das ohne HTTPS. Ein
Schlüssel, der lokal registriert wurde, gilt **nicht** auf dem Server: Die RP-ID ist an die
Domain gebunden. Auf dem Server registrierst du die Schlüssel deshalb neu.

## 12. Was bewusst nicht gemacht wird

- Kein Port des eigenen Rechners wird ins Internet geöffnet. Der lokale Runner verbindet sich
  ausgehend.
- Keine Abo-Anmeldungen (Claude CLI, ChatGPT) auf dem Server.
- Keine Datenbank als eigener Dienst. Die Ablage ist dateibasiert unter `/srv/nordbrise/data`.
- Kein Docker-Socket im Container und keine privilegierten Container.
