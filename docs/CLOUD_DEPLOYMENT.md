# Installation auf einem Hetzner-VPS

Ziel: Die Zentrale läuft rund um die Uhr auf einem kleinen VPS ohne GPU. Cloud-Aufgaben laufen
auch, wenn der eigene PC aus ist. Der Cloud-Betrieb ist **optional**: Ohne diese Installation
läuft alles wie bisher lokal unter `http://localhost:4780`.

Kosten: siehe `docs/OPERATIONS.md`, Abschnitt „Laufende Kosten“ (ungefähr 10–12 € im Monat).

## 1. Was installiert wird

| Teil | Wie | Rechte |
|---|---|---|
| Caddy | Container `caddy:2`, Ports 80/443 | nur `NET_BIND_SERVICE` |
| Zentrale (Manager) | Container aus `deploy/Dockerfile` | uid/gid 10001 (`nordbrise-manager`), zusätzlich Gruppe 10003, Root-Dateisystem nur lesbar, keine Capabilities, `no-new-privileges`, 1 GB RAM, 256 Prozesse |
| Sandbox-Runner | systemd-Dienst auf dem Host (`deploy/systemd/nordbrise-sandbox-runner.service`) | eigener Benutzer `nordbrise-runner` (uid/gid 10002), zusätzlich Gruppe 10003; führt Befehle in bubblewrap aus |
| Backups | systemd-Timer + restic auf eine Hetzner Storage Box | root |

Der Sandbox-Runner ist bewusst **kein** Container. bubblewrap braucht User-Namespaces, und die
gibt es in einem Container nur mit gelockerten Docker-Rechten. Der Runner läuft deshalb als
unprivilegierter Benutzer auf dem Host und erreicht die Zentrale nur über `127.0.0.1:4780`.

**Getrennte Identitäten.** Manager und Runner teilen sich keine uid und keine gid. Der Runner
kann den Hauptschlüssel, die Daten der Zentrale (Datensätze, Audit-Log, verschlüsselte Zugänge)
und nicht freigegebene Projekte nicht lesen. Er kommt nur an freigegebene Projekte (über die
Gruppe `nordbrise-projects`, 10003) und an seinen eigenen Statusordner. Das erzwingen die
Dateirechte selbst; die systemd-Härtung (`InaccessiblePaths`) ist eine zweite Schicht.
`deploy/isolation.mjs` legt die Rechte an und prüft sie (Abschnitt 8).

| Pfad | Besitzer | Rechte |
|---|---|---|
| `/etc/nordbrise` | root:10001 | 0750 |
| `/etc/nordbrise/master.key` | root:10001 | 0440 |
| `/srv/nordbrise/data` | 10001:10001 | 0700 |
| `/srv/nordbrise/projects` | 10001:10003 | 0710 (Runner darf durch, aber nicht auflisten) |
| `/srv/nordbrise/projects/<p>` freigegeben | 10001:10003 | 3770 (Sticky-Bit: `.git` kann der Runner nicht wegschieben) |
| … darin die Arbeitsdateien | 10002:10003 | Gruppe wie Besitzer (der Manager liest mit) |
| … darin `.git` | 10001:10003 | 2750, Dateien ohne Gruppen-Schreibrecht: der Manager führt dort `git` aus, eine vom Runner eingeschleuste Git-Konfiguration liefe sonst mit Manager-Rechten |
| `/srv/nordbrise/projects/<p>` nicht freigegeben | 10001:10003 | 0700 |
| `/var/lib/nordbrise-runner` | 10002:10002 | 0700 |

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
groupadd --system --gid 10001 nordbrise-manager
useradd --system --uid 10001 --gid 10001 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin nordbrise-manager
groupadd --system --gid 10002 nordbrise-runner
useradd --system --uid 10002 --gid 10002 --no-create-home --home-dir /var/lib/nordbrise-runner --shell /usr/sbin/nologin nordbrise-runner
groupadd --system --gid 10003 nordbrise-projects
```

Den Runner **nicht** in die Gruppen `nordbrise-manager` oder `docker` aufnehmen. Die Gruppe
`nordbrise-projects` bekommt er über die systemd-Unit (`SupplementaryGroups`). Die Ordner legt
`deploy/isolation.mjs setup` an, sobald der Code da ist (Abschnitt 5).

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
(umask 0277 && openssl rand -hex 32 > /etc/nordbrise/master.key)
/opt/node22/bin/node /opt/nordbrise/deploy/isolation.mjs setup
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

Nur **YubiKeys mit gültiger Yubico-Attestierung** werden angenommen (`docs/WEBAUTHN_SECURITY.md`).
Fragt der Browser „Marke und Modell des Sicherheitsschlüssels anzeigen?“, mit **Zulassen**
antworten, sonst wird der Schlüssel abgelehnt. Passkeys aus Handy oder Passwortmanager werden
abgelehnt. Danach Plan 1 in `docs/TEST_PLANS.md` durchgehen.

Danach meldest du dich nur noch mit einem der Schlüssel an. Eine Passwort-Anmeldung gibt es nicht.

```bash
docker compose -f deploy/compose.yaml --env-file deploy/.env exec manager node bin/manager.mjs self-check
```

`self-check` prüft:

- Origin (https) und Sandbox-Modus;
- Hauptschlüssel außerhalb der Daten und nicht für andere lesbar;
- Daten- und Projektverzeichnis für andere geschlossen; Zentrale läuft nicht als root;
- Schema; Owner mit Haupt- und Backup-Schlüssel;
- neue Schlüssel nur als geprüfte YubiKeys, jeder aktive Schlüssel Yubico-geprüft, nur
  gerätegebundene Schlüssel;
- ein Backup, das höchstens 36 Stunden alt und nur für den Besitzer lesbar ist (fehlt direkt nach
  der Installation, bis der Backup-Timer einmal gelaufen ist);
- abgerechnete APIs und Cloud-Agenten (nur Anzeige).

Die Trennung von Zentrale und Runner prüft `deploy/isolation.mjs verify` (als root, läuft vor
jedem Start des Runners automatisch).

Container-Images sind per Digest gepinnt (`deploy/Dockerfile`, `deploy/compose.yaml`);
Dependabot schlägt Updates als PR vor.

## 8. Sandbox-Runner verbinden

0. Projekte anlegen und die freigeben, an denen der Runner arbeiten darf (als root, Runner
   gestoppt; `setup` und `release` verweigern sonst). Alle anderen bleiben für ihn unlesbar.
   Ein Projekt immer mit `add` anlegen: Das legt den Ordner privat an (0700). Ein Ordner, der
   ohne `add` entsteht (z. B. `git clone` als root mit Umask 022), ist für den Runner lesbar,
   bis `setup` läuft; `verify` meldet das als `FAIL`, und der Runner startet dann nicht.

```bash
N=/opt/node22/bin/node; I=/opt/nordbrise/deploy/isolation.mjs
$N $I add <projekt> && git clone <url> /srv/nordbrise/projects/<projekt> && $N $I setup
$N $I release <projekt>
```

1. Im Control Center: Reiter **Runner** → „Runner anlegen“ → Art **Sandbox (auf dem Server)**,
   die Projekte auswählen, mit dem Schlüssel bestätigen. Die Oberfläche zeigt einen
   Registrierungsbefehl mit Einmal-Token (30 Minuten gültig).
2. Auf dem Host ausführen. Wichtig: `--url http://127.0.0.1:4780` statt der öffentlichen Adresse,
   damit der Runner nicht über das Internet geht:

```bash
cd /opt/nordbrise
sudo -u nordbrise-runner NORDBRISE_RUNNER_DIR=/var/lib/nordbrise-runner /opt/node22/bin/node bin/runner.mjs register --url http://127.0.0.1:4780 --runner rn_… --token …
sudo -u nordbrise-runner NORDBRISE_RUNNER_DIR=/var/lib/nordbrise-runner /opt/node22/bin/node bin/runner.mjs projects-root /srv/nordbrise/projects
sudo -u nordbrise-runner NORDBRISE_RUNNER_DIR=/var/lib/nordbrise-runner /opt/node22/bin/node bin/runner.mjs toolchain /opt/node22
sudo -u nordbrise-runner NORDBRISE_RUNNER_DIR=/var/lib/nordbrise-runner /opt/node22/bin/node bin/runner.mjs self-test
```

3. Den Dienst einrichten:

```bash
cp /opt/nordbrise/deploy/systemd/nordbrise-sandbox-runner.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now nordbrise-sandbox-runner
```

4. Die tatsächlichen Rechte prüfen. Der Befehl liest uid, gid, Gruppen, Capabilities und
   `NoNewPrivs` der **laufenden** Prozesse aus `/proc` und versucht dann wirklich, als Runner bzw.
   Manager zu lesen, aufzulisten und zu schreiben: Hauptschlüssel, jede Datei der Zentrale, jedes
   Projekt und dessen `.git`, den Statusordner. Außerdem meldet er Hardlinks aus nicht
   freigegebenen in freigegebene Projekte. Jede Abweichung ist ein `FAIL`; der Exit-Code ist
   dann 1. Dieselbe Prüfung (mit den festen ids) läuft vor jedem Start des Runners
   (`ExecStartPre`): Schlägt sie fehl, startet er nicht.

```bash
/opt/node22/bin/node /opt/nordbrise/deploy/isolation.mjs verify \
  --runner-pid "$(systemctl show -p MainPID --value nordbrise-sandbox-runner)" \
  --manager-pid "$(docker inspect -f '{{.State.Pid}}' nordbrise-manager-1)"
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
   - Codex: `OPENAI_API_KEY` — OpenAI-API, **separat abgerechnet**, ein ChatGPT-Abo genügt
     nicht; vorher ein Ausgabenlimit im OpenAI-Projekt setzen;
   - Gemini: `GEMINI_API_KEY` — Gemini-API, separat abgerechnet.

   Kostenarten im Überblick: `docs/PROVIDER_INTEGRATIONS.md`, Abschnitt 0. Gepinnte
   Action-Versionen und Updates: `docs/GITHUB_ACTIONS.md` (Vorlage `dependabot.yml` mitkopieren).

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
