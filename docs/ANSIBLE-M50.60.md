# Roadmapper aus einem freigegebenen GitHub Release installieren

Diese Anleitung setzt das freigegebene Release `v4.0.0` für `olllowitsch/roadmapper-public` voraus. Das Setup ist ausschließlich für eine Neuinstallation vorgesehen. Der Controller benötigt freie Zielpfade, Dienstkonten, Datenbank, Rollen und Ports. Bei einer vorhandenen Installation oder Reservierung abbrechen, auch wenn sie dieselbe Version hat. Keine Daten oder Sperren löschen.

## Einsatzbereiche

| Weg | Voraussetzungen | Prüfung |
| --- | --- | --- |
| [Setup](#setup) | Freies Ziel mit vorbereitetem Hostprofil oder freigegebener dedizierter Paketinstallation | Die leere Datenbank wird gesichert und mit den SQL-Dateien 001–076 initialisiert. Nach dem einmaligen Setup Schema 076 und den authentifizierten Heartbeat prüfen. |
| [Backup und Restore](#backup-und-wiederherstellung) | Verwaltete 4.0.0 mit Schema 076, `dedicated/nginx_private` oder `shared/nginx_existing` | Vollsicherung auf einem separaten, isolierten Zielcluster wiederherstellen und die Aktivierung gesondert bestätigen. Externe Agent-Registrierungen werden am Ziel deaktiviert. |
| [Externer Agent](#optionaler-externer-agent) | Eigenes geprüftes Archiv von 4.0.0 und autorisierte Registrierung | Neuinstallation für genau eine UUID. Eine abgebrochene Ersteinrichtung nur mit derselben Auswahl fortsetzen. |

## Voraussetzungen

* Ubuntu Server 26.04 LTS auf amd64 mit systemd, synchronisierter Uhr, gültigem CA-Trust, System-Python 3.14, python3-venv, curl, ca-certificates, openssl, tar, gzip, util-linux und APT. Root-Sitzung mit eigenem Home und vertrauenswürdigem PATH verwenden. Freien Platz für Downloads, Entpacken, virtuelle Umgebung, das installierte Release und Sicherungen einplanen.
* Git (Ubuntu-Paket `git`) wird für Git-Workspaces und deren Sicherung benötigt. Auf Shared und bei deaktivierter Paketinstallation vor Setup bereitstellen. Auf Dedicated berücksichtigt der Paketplan fehlendes Git bei ausdrücklich erlaubter Paketinstallation. Auf externen Agent-Hosts mit Git-Workspaces Git separat bereitstellen.
* Ausgehendes HTTPS zu GitHub und seinen Release-Weiterleitungszielen. Nur für Paketinstallationen zusätzlich Ubuntu-Paketquellen. Alle Ansible-Wheels, Node 24, Produktionsmodule und Go-Binaries kommen im jeweiligen Archiv mit. Der Zielhost braucht weder Entwicklungsserver noch Git-Checkout, SCP, npm, Go, Compiler oder PyPI.
* Dediziert mit privatem Nginx den passenden PG-Cluster vorsehen (PostgreSQL 18). Nur auf einem dedizierten Ziel darf `install_packages: true` fehlende Ubuntu-Pakete und einen neuen Defaultcluster auf Port 5432 einrichten. Ein bereits installierter PostgreSQL-Server muss vor dem Setup erreichbar sein. Paketindizes davor prüfen. Shared benötigt einen laufenden PG16- oder PG18-Cluster über lokalen Unix-Socket mit Peer-Zugang sowie laufenden Ubuntu-Nginx mit sites-enabled und eigenem freien TLS-Port. Keine fremden DBs, Rollen oder Sites übernehmen. Weitere [Installationsprofile](ANSIBLE-M50.20.md) benötigen ein eigenes Sicherungs- und Wiederherstellungskonzept.
* DNS, lokale IPv4-Adresse, freien Web-Port und HTTPS-Origin festlegen. Zertifikatskette mit passendem SAN und passwortfreiem Schlüssel unter root-kontrollierten Pfaden wie /etc/roadmapper-install-tls bereitstellen. Schlüssel 0600, keine Schreibrechte für Gruppe oder andere. Private CA bei Browser und Agent vertrauen. Für den privaten Proxy keine Pfade unter /root, /home oder /tmp verwenden.

## Vertrauenskette und Bootstrap

Repository, exakten Tag und **SHA-256 von roadmapper.py über einen unabhängigen, authentisierten Kanal** beziehen. Keine Prüfsumme allein aus demselben Download übernehmen. In einer privaten Root-Shell den freigegebenen Pin einsetzen. Bei Fehler abbrechen.

```bash
set -eu
umask 077
repo='olllowitsch/roadmapper-public'
tag='v4.0.0'
pin='UNABHAENGIG_BESTAETIGTE_64_HEXZEICHEN'
dir=$(mktemp -d /root/roadmapper-release.XXXXXXXX)
cd "$dir"
curl --fail --show-error --location --proto '=https' --proto-redir '=https' \
  "https://github.com/$repo/releases/download/$tag/roadmapper.py" -o roadmapper.py
printf '%s  roadmapper.py\n' "$pin" | sha256sum --strict -c -
rm_release() { python3 -I "$dir/roadmapper.py" --repo "$repo" --tag "$tag" "$@"; }
rm_release bootstrap
```

Der geprüfte Launcher bindet Repository, Tag und drei Archivhashes. SHA256SUMS listet dieselben Dateien sowie den Launcher zur Gegenprüfung. Jede Aktion prüft den benötigten Download unter ~/.roadmapper-releases erneut, entpackt frisch und prüft das innere Verzeichnis gegen SHA256SUMS. Bootstrap und Recovery nennen den neuen Pfad und die eigene Ansible-Umgebung. Alte Extraktionen werden nie für die Ausführung wiederverwendet. Bei Hashfehler abbrechen, Quelle prüfen und den betroffenen Cache-Eintrag nach Klärung separat sichern und aus dem Cache nehmen.

## Setup

Im ausgegebenen Installationsverzeichnis stehen INSTALL.md und ansible/operator.example.yml. Die Vorlage außerhalb des Downloads als /root/operator.yml speichern. Das Profil und die Pfade gemäß INSTALL.md an das freigegebene Ziel anpassen. Bootstrap und Start erfolgen über den Launcher. Beispiel für Dedicated mit vorbereiteten Paketen, private CA bei öffentlichem Trust weglassen.

```yaml
host_mode: dedicated
origin: https://app.example.invalid:18443
web_port: 8081
postgresql:
  socket: /run/postgresql
  port: 5432
install_packages: false
tls:
  mode: nginx_private
  listen: 192.0.2.10
  certificate: /etc/roadmapper-install-tls/fullchain.pem
  key: /etc/roadmapper-install-tls/key.pem
  ca_file: /etc/roadmapper-install-tls/ca.pem
password_file: /root/roadmapper-password
```

Für Shared `host_mode: shared`, `tls.mode: nginx_existing` und `install_packages: false` setzen. Bei bereits belegtem externem Agent-Dienst zusätzlich auf oberster Ebene `local_agent: isolated` wählen. Adressen und Dateien an den Host anpassen. Das selbst gewählte nicht leere UTF-8-Passwort (maximal 256 Bytes, kein CR, LF oder NUL) privat in einer regulären root-eigenen Datei mit Modus 0600 bereitstellen. Keine Geheimnisse in Argumenten oder Terminalprotokollen.

```bash
rm_release setup --operator /root/operator.yml
rm_release setup --operator /root/operator.yml --apply
```

Ohne `--apply` erfolgt die Vorprüfung. Die zweite Zeile nur nach erfolgreicher Prüfung und eigener Freigabe ausführen. Der Launcher prüft die Auswahl erneut. Paketplanung, Dienst- und DB-Prüfungen erfolgen teilweise erst im Installationslauf. Danach die Passwortdatei sicher entfernen. Über die konfigurierte HTTPS-Origin anmelden, Version 4.0.0, Build, Schema 076 und aktuelle lokale Heartbeats kontrollieren. In einem separaten Testprojekt einen Shell-HELPER mit `printf 'installation-ok\n'` ausführen und Ausgabe sowie Exitcode 0 kontrollieren. Scheitert die Installation nach Reservierung, den Stand zur [Fehleranalyse](ANSIBLE-M50.20.md#abgebrochene-installation) erhalten.

## Backup und Wiederherstellung

Alle Jobs, Git- und Freigabevorgänge sowie Milestone-Läufe vor der Sicherung abschließen. Für das Wartungsfenster neue Aufträge und Schreibzugriffe aussetzen und Clients schließen. In der vorbereiteten Root-Shell zunächst die Werkzeuge aus dem geprüften Recovery-Paket entpacken.

```bash
rm_release recovery
```

Der Aufruf gibt den Pfad zum Recovery-Verzeichnis aus und lässt die Installation unverändert. Dort die [Recovery-Anleitung](ANSIBLE-M50.50.md) lesen. Für die Vollsicherung eine dauerhafte, root-eigene Ablage mit Modus 0700 und genügend Platz vorbereiten. Eine unabhängige geschützte Kopie außerhalb des Quelldateisystems einplanen. Den Mount des vorgesehenen Mediums vor jedem Lauf prüfen.

Im Recovery-Verzeichnis bei eigenen TLS-Dateien `bash ansible/recovery-local.sh backup /mnt/roadmapper-backups --tls-scope owned` ausführen. Bei externer PKI `--tls-scope external` wählen und die PKI separat sichern. Sicherung samt ausgegebener SHA-256 unabhängig prüfen und geschützt getrennt verwahren. Für die Wiederherstellungsprobe einen separaten, isolierten Host mit eigenem Cluster verwenden. Erst nach unabhängiger Prüfung der Quellsperre die Aktivierung am Ziel ausdrücklich bestätigen.

## Optionaler externer Agent

Der Launcher setzt auch auf dem Agent-Ziel Ubuntu 26.04 amd64 voraus. Für den Tag `v4.0.0` lädt der Launcher `roadmapper-agent-ansible-4.0.0-linux-amd64.tar.gz`. Die Version im Dateinamen steht stets ohne führendes `v`. Dieses Bundle enthält Playbook, Wheels und das innere Paket `roadmapper-external-agent-<version>-linux-amd64.tar.gz`. Der separate WebUI-Download `roadmapper-agent-<version>-linux-amd64.tar.gz` enthält den Shell-Installer. Die drei Archive sind nicht austauschbar.

Unter **Agents → New agent** eine eigene Registrierung für das freie Ziel anlegen. Auf dem Agent-Ziel ebenfalls den Vertrauensblock ausführen. Die root-private Datei /root/registration.private enthält genau drei Zeilen mit HTTPS-Origin, UUID und Token. Eine getrennte /root/agent.json enthält nur die Auswahl, zum Beispiel

```json
{
  "agent_action": "install",
  "agent_id": "00000000-0000-0000-0000-000000000000",
  "agent_credential_file": "/root/registration.private",
  "agent_ca_file": "/root/controller-ca.pem",
  "agent_workspaces": ["testprojekt"],
  "agent_maintenance_confirmed": true
}
```

Die UUID ersetzen und bei Systemvertrauen `agent_ca_file` weglassen. Nur im bestätigten exklusiven Wartungsfenster ohne offene Jobs und ohne zweite Instanz derselben UUID fortfahren. Nach erfolgreicher Prüfung mit der zweiten Zeile installieren.

```bash
rm_release agent --agent /root/agent.json
rm_release agent --agent /root/agent.json --apply
```

Den neuen bestätigten Pull, die PID, UUID und Version 4.0.0 prüfen. Nur bei einer unterbrochenen Ersteinrichtung mit passendem Journal in der JSON-Datei `agent_action` auf `resume` setzen und ausschließlich `agent_id` sowie `agent_maintenance_confirmed` beibehalten. Beide Aufrufe mit demselben geprüften Archiv wiederholen. Die [Agent-Anleitung](ANSIBLE-M50.40.md) beschreibt die Voraussetzungen, die [Toolchain-Anleitung](AGENT-TOOLCHAIN.md) die CLI, Anmeldung und Sandbox-Prüfung.

## Fehler eingrenzen

* Uhrzeit oder TLS prüfen mit `timedatectl status`, NTP, Gültigkeitszeitraum und CA-Kette. Prüfungen niemals abschalten.
* Bei APT-Sperren laufende Arbeit abwarten. Keine Sperrdateien entfernen. Bei fehlenden Kandidaten oder 404 Paketquellen und Indexalter prüfen, auf Dedicated bei Bedarf separat aktualisieren. Shared-Pakete vom Hostbetreiber vorbereiten lassen.
* Bei Downloadfehler Repository, exakten Tag, Freigabestatus, Assetnamen, DNS, HTTPS-Weiterleitungen und freien Speicher prüfen. Kein automatischer Wechsel auf latest oder ein anderes Release.
