# Roadmapper aus einem freigegebenen GitHub Release installieren

Diese Anleitung setzt ein vom Betreiber freigegebenes öffentliches Release voraus. Das Release `v3.0.0` verwendet Schema 061.

**Vor einer zusätzlichen Agent-Registrierung** zuerst den gesamten Controller-Updateplan prüfen. Bereits eine weitere Registrierung sperrt spätere Controller-Wechsel, auch deaktiviert. Die Installation richtet einen lokalen Agent ein. Damit sind die folgenden Prüfungen ohne weitere Registrierung möglich.

## Installations-, Update- und Recovery-Matrix

| Weg | Unterstützter Ausgangsstand | Prüfung |
| --- | --- | --- |
| Setup | Frischer Ubuntu-26.04-amd64-Host mit vorbereitetem Ziel oder ausdrücklich freigegebener dedizierter Paketinstallation | Schema 001–061 aus dem geprüften Installationspayload. Ein erneuter Lauf mit derselben Auswahl prüft die Historie und verwendet DB, Anmeldung und Agent-Identität weiter. |
| Controller-Update | Vom Installer verwalteter interner V3-Stand `1.0.0-m90.40.r1.agent-management.rc1` **mit vollständigem Schema 061** und gültigem Payload-Hash | Identische Namen und Inhalte der Migrationen und identische DB-Historie. Wartung, Backup und Linkwechsel ohne Schemamigration. Identisches Zielpayload ist wiederholbar. |
| Backup/Restore | Verwaltetes internes V3 oder `3.0.0`, jeweils Schema 061 | Vollständiges Backup auf separatem Zielcluster wiederherstellen und separat bestätigen. Externe Agent-Registrierungen bleiben im Backup und werden am Restore-Ziel deaktiviert. |
| Rollback | Aktives V3-Update und lokal vorhandener, byteidentischer interner V3-Ausgangspayload | Gleiche Migrationen und DB-Historie, private Sicherung und erneuter Dienstnachweis vor Abschluss. |
| Externer Agent | Eigenes geprüftes `3.0.0`-Archiv und autorisierte Registrierung | Agent-Installation, Update und Resume verwenden UUID, Freigabe und Archivdigest. Der Agent führt keine DB-Migration aus. |

V2, ältere rc1-Datenbanken, fremde Installationen, abweichende Historien und
Ersatzpayloads derselben öffentlichen Version sind vom V3-Controller-Update
ausgeschlossen. Ein manuell gestagter interner Controller ohne Ansible-Reservierung
und Payload-Bindung folgt dem internen Aktivierungsverfahren. Historische
`setup.sh`-, `update.sh`- und alte Backup-Verfahren gelten nur für ihre
damaligen Installationen. Die Host-Erprobung folgt in M30.30. Ubuntu 24.04
bleibt für die V3-Freigabe vertagt.

## Voraussetzungen

* Ubuntu Server 26.04 LTS auf amd64 mit systemd, synchronisierter Uhr, gültigem CA-Trust, System-Python 3.14, python3-venv, curl, ca-certificates, openssl, tar, gzip, util-linux und APT. Root-Sitzung mit eigenem Home und vertrauenswürdigem PATH verwenden. Freien Platz für Downloads, Entpacken, virtuelle Umgebung, beide Releases und Sicherungen einplanen.
* Git (Ubuntu-Paket `git`) wird für Git-Workspaces und deren Sicherung benötigt. Auf Shared und bei deaktivierter Paketinstallation vor Setup bereitstellen. Auf Dedicated berücksichtigt der Paketplan fehlendes Git bei ausdrücklich erlaubter Paketinstallation. Auf externen Agent-Hosts mit Git-Workspaces Git separat bereitstellen.
* Ausgehendes HTTPS zu GitHub und seinen Release-Weiterleitungszielen. Nur für Paketinstallationen zusätzlich Ubuntu-Paketquellen. Alle Ansible-Wheels, Node 24, Produktionsmodule und Go-Binaries kommen im jeweiligen Archiv mit. Der Zielhost braucht weder Entwicklungsserver noch Git-Checkout, SCP, npm, Go, Compiler oder PyPI.
* Dediziert mit privatem Nginx den passenden PG-Cluster vorsehen (PostgreSQL 18). Nur hier darf `install_packages: true` fehlende Ubuntu-Pakete und einen neuen Defaultcluster auf Port 5432 einrichten. Paketindizes davor prüfen. Shared benötigt einen laufenden PG16- oder PG18-Cluster über lokalen Unix-Socket mit Peer-Zugang sowie laufenden Ubuntu-Nginx mit sites-enabled und eigenem freien TLS-Port. Keine fremden DBs, Rollen oder Sites übernehmen. Das Profil mit extern verwaltetem Proxy liegt außerhalb dieses Updatepfads.
* DNS, lokale IPv4-Adresse, freien Web-Port und HTTPS-Origin festlegen. Zertifikatskette mit passendem SAN und passwortfreiem Schlüssel unter root-kontrollierten Pfaden wie /etc/roadmapper-install-tls bereitstellen. Schlüssel 0600, keine Schreibrechte für Gruppe oder andere. Private CA bei Browser und Agent vertrauen. Für den privaten Proxy keine Pfade unter /root, /home oder /tmp verwenden.

## Vertrauenskette und Bootstrap

Repository, exakten Tag und **SHA-256 von roadmapper.py über einen unabhängigen, authentisierten Kanal** beziehen. Keine Prüfsumme allein aus demselben Download übernehmen. In einer privaten Root-Shell die drei Platzhalter ersetzen. Für jedes neue Zielrelease diesen Block erneut ausführen. Bei Fehler abbrechen.

```bash
set -eu
umask 077
repo='OWNER/REPOSITORY'
tag='v3.0.0'
pin='UNABHAENGIG_BESTAETIGTE_64_HEXZEICHEN'
dir=$(mktemp -d /root/roadmapper-release.XXXXXXXX)
cd "$dir"
curl --fail --show-error --location --proto '=https' --proto-redir '=https' \
  "https://github.com/$repo/releases/download/$tag/roadmapper.py" -o roadmapper.py
printf '%s  roadmapper.py\n' "$pin" | sha256sum --strict -c -
rm_release() { python3 -I "$dir/roadmapper.py" --repo "$repo" --tag "$tag" "$@"; }
rm_release bootstrap
```

Der geprüfte Launcher bindet Tag und vier Archivhashes. SHA256SUMS listet dieselben Dateien sowie den Launcher zur Gegenprüfung. Jede Aktion prüft den benötigten Download unter ~/.roadmapper-releases erneut, entpackt frisch und prüft das innere Verzeichnis gegen SHA256SUMS. Bootstrap und Recovery nennen den neuen Pfad und die eigene Ansible-Umgebung. Alte Extraktionen werden nie für die Ausführung wiederverwendet. Bei Hashfehler abbrechen, Quelle prüfen und den betroffenen Cache-Eintrag nach Klärung separat sichern und aus dem Cache nehmen.

## Setup

Im ausgegebenen Installationsverzeichnis stehen INSTALL.md und ansible/operator.example.yml. Die Vorlage außerhalb des Downloads als /root/operator.yml speichern. Für diesen Weg nur die Konfiguration aus INSTALL.md verwenden. Bootstrap und Start erfolgen über den Launcher. Beispiel für Dedicated mit vorbereiteten Paketen, private CA bei öffentlichem Trust weglassen.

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
rm_release setup --operator /root/operator.yml --apply
```

Ohne `--apply` erfolgt die Prüfung. Apply wiederholt sie vor dem Eingriff. Paketplanung, echte Dienst- und DB-Prüfungen erfolgen teilweise erst im Installationslauf. Danach Passwortdatei sicher entfernen und password_file für weitere Läufe weglassen. Mit unveränderter Auswahl und Konfiguration sind keine erneute Provisionierung und kein Dienstwechsel zu erwarten. Über die konfigurierte HTTPS-Origin anmelden, Version und Build, aktuelle lokale Heartbeats und in einem separaten Testprojekt einen Shell-HELPER mit `printf 'installation-ok\n'` prüfen. Ausgabe und Exitcode 0 kontrollieren.

## Backup und Update

Der V3-Updatepfad verwendet die verwalteten Units der oben genannten Ausgangsinstallation. Clients vor der Wartung schließen. Beim privaten nginx trennt der Helper offene HTTP- und SSE-Verbindungen per SIGTERM, bevor der Webdienst stoppt. Die temporäre Startsperre begrenzt diesen Proxy-Stopp auf 15 Sekunden ohne SIGKILL. Die Prüfung benötigt cgroup v2. Bei fehlgeschlagenem Stopp keine Sicherung oder Umschaltung erzwingen. Wiederanlauf, HTTPS, Heartbeat und ein eventuell verbliebenes /etc/roadmapper/update-pending.json prüfen. Den Marker niemals manuell umgehen. Shared-Nginx läuft weiter.

**Jede zusätzliche Registrierung, auch deaktiviert, sperrt den Controller-Wechsel.** Nicht durch Löschen oder direkte DB-Eingriffe umgehen. Bei bestehender Sperre den Wechsel zurückstellen. Alle Jobs, Git- und Freigabevorgänge abschließen und Berichte bestätigen lassen. Im Wartungsfenster vor jedem Wechsel die Datenbank und Installation sichern.

```bash
rm_release recovery
```

Für ein Backup der unterstützten Schema-061-Installationen den geprüften V3-Launcher verwenden. Der Recovery-Aufruf ändert das installierte Release nicht. Das autorisierte Ziel muss dauerhaft, kanonisch und root-eigen (0700) sein, mit root-kontrollierten Eltern und ohne Überschneidung mit den Quellbäumen. Lokale Backups auf demselben Dateisystem sind ohne Rückfrage zulässig, auch automatisiert. Bei Verlust dieses Dateisystems können auch lokale Sicherungen verloren gehen. Die Warnung auf stderr blockiert den Lauf nicht. Eine unabhängige Kopie wird empfohlen. Ein anderer Mount oder Netzspeicher garantiert keine physische Trennung. Bei vorgesehenem Fremdmedium vor jedem Lauf dessen Einbindung prüfen. Die separate Retention verlangt weiterhin ein vom Root-Dateisystem verschiedenes dauerhaftes Dateisystem.

Im frisch ausgegebenen Recovery-Verzeichnis docs/ANSIBLE-M50.50.md lesen. Auf einem vorbereiteten privaten Backupziel mit genügend Platz dort `bash ansible/recovery-local.sh backup /mnt/roadmapper-backups --tls-scope owned` ausführen. Bei externer PKI `--tls-scope external` wählen und die PKI separat sichern. Sicherung samt ausgegebener SHA-256 unabhängig prüfen und geschützt getrennt verwahren. Für Restore und Rollback gelten die separaten Bestätigungen und Kompatibilitätsgrenzen der Recovery-Anleitung. Ein älteres Update-Archiv ist kein allgemeines Rollbackziel.

Für das **Zielrelease** den Vertrauensblock mit neuem Tag und neuem Pin ausführen. Als Quelle den installierten Payload-Hash verwenden, nicht die äußere Archivprüfsumme. Den Wert mit der Installationsreservierung in /etc/roadmapper/install.json abgleichen.

```bash
source_hash=$(readlink /opt/roadmapper/current)
rm_release update --source "$source_hash"
rm_release update --source "$source_hash" --apply
rm_release update --source "$source_hash" --apply
```

Erwartet werden Ready, Verified und Already verified. Im Browser Build, Agent, HELPER, Projekt, Workspace und bestehende Jobs prüfen. Der Updateweg erstellt vor Umschaltung zusätzlich einen DB-Dump. Bei Abbruch Journal und Sicherungen erhalten. Keine Pending-Marken entfernen. Die Wiederholung desselben Update-Payloads ist zulässig. Ein anderer Payload derselben Version und Downgrades werden abgewiesen.

## Optionaler externer Agent

Für den Tag `v3.0.0` lädt der Launcher `roadmapper-agent-ansible-3.0.0-linux-amd64.tar.gz`. Die Version im Dateinamen steht stets ohne führendes `v`. Dieses Bundle enthält Playbook, Wheels und das innere Paket `roadmapper-external-agent-<version>-linux-amd64.tar.gz`. Der separate WebUI-Download `roadmapper-agent-<version>-linux-amd64.tar.gz` enthält den Shell-Installer. Die drei Archive sind nicht austauschbar.

**Vor Agents → New agent die Updatesperre beachten.** Diese Entscheidung blockiert weitere Controller-Updates auch nach Deaktivierung. Nur nach bewusster Entscheidung registrieren. Auf dem Agent-Ziel ebenfalls den Vertrauensblock ausführen. Die root-private Datei /root/registration.private enthält genau drei Zeilen mit HTTPS-Origin, UUID und Token. Eine getrennte /root/agent.json enthält nur die Auswahl, zum Beispiel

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

UUID ersetzen, CA bei Systemvertrauen weglassen. Nur im bestätigten exklusiven Wartungsfenster ohne offene Jobs und ohne zweite Instanz derselben UUID fortfahren. `rm_release agent --agent /root/agent.json` prüfen, dann mit zusätzlichem `--apply` ausführen. Für Agent-Updates nach neuem Vertrauensblock nur agent_action mit Wert update, agent_id und agent_maintenance_confirmed angeben. Bei unterbrochenem Wechsel mit identischer Auswahl und Aktion resume fortsetzen. Neuen bestätigten Pull, PID und UUID prüfen. Codex erfordert separat CLI, Anmeldung und Sandbox-Prüfung.

## Fehler eingrenzen

* Uhrzeit oder TLS prüfen mit `timedatectl status`, NTP, Gültigkeitszeitraum und CA-Kette. Prüfungen niemals abschalten.
* Bei APT-Sperren laufende Arbeit abwarten. Keine Sperrdateien entfernen. Bei fehlenden Kandidaten oder 404 Paketquellen und Indexalter prüfen, auf Dedicated bei Bedarf separat aktualisieren. Shared-Pakete vom Hostbetreiber vorbereiten lassen.
* Bei Downloadfehler Repository, exakten Tag, Freigabestatus, Assetnamen, DNS, HTTPS-Weiterleitungen und freien Speicher prüfen. Kein automatischer Wechsel auf latest oder ein anderes Release.
