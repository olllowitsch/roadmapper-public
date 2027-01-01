# M50.20 · Lokale Neuinstallation

Das Archiv enthält die gebaute Webanwendung mit Produktionsabhängigkeiten und Node.js 24, den lokalen Agent für Linux x86-64, Ansible, SQL-Dateien 001–076, Prüfsummen und diese Anleitung. Die Installation benötigt keinen Checkout, npm, Go, Entwicklungsserver oder SSH. Der Launcher installiert Ansible aus den gebündelten Wheels. Für fehlende Ubuntu-Pakete sind bei entsprechender Freigabe die Ubuntu-Quellen erforderlich.

Für GitHub Releases den geprüften Launcher gemäß README verwenden. Das Setup ist ausschließlich für eine Neuinstallation vorgesehen. Auch bei derselben Version weist es bestehende Installationen zurück. Vor dem Start prüfen, dass alle vorgesehenen Roadmapper-Pfade, Konten, Units, DB-Namen und Rollen frei sind. Vorhandene Installationen, Reservierungen und Daten unverändert lassen.

## Zielprofil wählen

| Einstellung | Verhalten |
| --- | --- |
| `host_mode: dedicated` | Ein bereits installierter PostgreSQL-Server muss auf dem konfigurierten Socket laufen. Mit `install_packages: true` darf Ansible auch fehlende Ubuntu-Pakete installieren und den Ubuntu-Defaultcluster `main` auf Port 5432 starten. Paketstarts werden für diesen Schritt unterdrückt. Eine dabei neu installierte native Nginx-Unit bleibt deaktiviert, wenn Roadmapper seine private Proxy-Unit verwendet. |
| `host_mode: shared` | PostgreSQL und ggf. Nginx ausdrücklich bereitstellen. Die Installation verbindet sich über den angegebenen Unix-Socket mit dem laufenden Cluster. |
| `tls.mode: nginx_existing` | Nutzt den laufenden Ubuntu-Dienst `nginx.service` mit Standardkonfiguration und `sites-enabled`-Include. Auf Shared Hosts verwendet Roadmapper einen separaten freien HTTPS-Port. Ein vorhandener Hostname kann auf diesem Port erneut verwendet werden. Der Installer fügt ausschließlich `/etc/nginx/sites-enabled/roadmapper-install.conf` hinzu und prüft die Gesamtkonfiguration vor einem Reload. |
| `tls.mode: nginx_private` | Dedizierter Host mit freiem HTTPS-Listener. Startet `roadmapper-proxy.service` mit eigener Nginx-Konfiguration und einem ausdrücklich gewählten IPv4-Listener. Ein bereits vorhandener Nginx bleibt in seiner bisherigen Verwaltung. |
| `tls.mode: external` | Der Betreiber konfiguriert einen vorhandenen HTTPS-Proxy mit Ziel `http://127.0.0.1:<web_port>`. Er muss vom Ziel und vom Browser über `origin` erreichbar sein. Beispiel für Nginx im entpackten Archiv unter `ansible/roles/roadmapper_install/templates/site.conf.j2`. |

Die gebündelte Sicherung und Wiederherstellung unterstützt `dedicated/nginx_private` und `shared/nginx_existing`. Für andere Kombinationen vorab ein eigenes Sicherungs- und Wiederherstellungsverfahren festlegen.

Für v4.0.0 auf Ubuntu 26.04 gilt bei Dedicated PostgreSQL 18. Ein vorbereiteter Shared-Cluster darf PostgreSQL 16 oder 18 verwenden. Der Installer fragt die Serverversion über `postgresql.socket` und `postgresql.port` ab. Auf Shared setzt `postgresql.major` optional die erwartete Version. Die Clientwerkzeuge des ermittelten Majors müssen vorhanden sein. Auf Shared Hosts werden keine PostgreSQL-Pakete installiert und keine Cluster gestartet. Die Ubuntu-Standardinstallation mit lokaler Peer-Authentifizierung ist kompatibel. Ein geteiltes Ziel muss lokale Peer-Anmeldung für `postgres` als PostgreSQL-Administrator und `roadmapper-web` als Laufzeitrolle erlauben. Vorhandene Cluster-Konfiguration und fremde Datenbanken bleiben erhalten. Die Namen `roadmapper`, `roadmapper_owner` und `roadmapper-web` müssen im ausgewählten Cluster verfügbar sein. `roadmapper_owner` besitzt Datenbank und Migrationstabellen und hat kein LOGIN. Der Webdienst verwendet die gleichnamige OS- und PostgreSQL-Rolle ohne DDL-Rechte. Nur die für die Provisionierung benötigten geschützten Logging-Parameter erhalten ein `SET`-Grant. Die Standardwerte des Clusters bleiben erhalten.

Für `install_packages: true` auf dem dedizierten Ziel müssen die Ubuntu-APT-Indizes bereits vorliegen. Falls nötig aktualisiert der Betreiber sie vorab mit `apt-get update`. Ansible prüft vor der Installationsreservierung den dpkg-Status und den simulierten Paketplan. Simulation und Installation verwenden dieselben ermittelten Kandidatenversionen. Plant APT Änderungen an bereits installierten Paketen oder schlägt die Simulation fehl, bricht der Lauf mit dem Paketplan ab. Die benötigten Paketabhängigkeiten bereitet der Betreiber dann ausdrücklich separat vor.

Für HTTPS eine kanonische Origin mit bereits auflösbarem DNS-Namen oder explizit gewählter IPv4-Adresse eintragen. Ein abweichender HTTPS-Port gehört in die Origin, etwa `https://roadmapper.example.invalid:18443`. Bei verwaltetem Nginx die Pfade zum vorhandenen Serverzertifikat mit Zertifikatskette und zum zugehörigen Schlüssel angeben. Der DNS-Name bzw. die IPv4-Adresse muss im Subject Alternative Name (SAN) abgedeckt sein. Nginx liest die Originale. Bei privater CA `tls.ca_file` angeben und die CA auch auf dem Browser-Testsystem vertrauen. Ohne diese Einstellung gilt der System-Truststore. Der lokale Agent prüft Zertifikatskette und Hostname. Er verwendet dieselbe HTTPS-Origin wie der Browser. Hosts-Datei und DNS werden vom Betreiber verwaltet.

Für `nginx_private` müssen Zertifikat und Schlüssel im Dateisystem der Proxy-Unit sichtbar sein. `ProtectHome` sperrt `/root`, `/home` und `/run/user`. `PrivateTmp` und `PrivateDevices` trennen `/tmp`, `/var/tmp` und `/dev` vom Host. Der Installer prüft auch die Ziele aller Symlinks. Ein geeignetes Verzeichnis ist `/etc/roadmapper-install-tls` mit Eigentümer `root:root` und Modus `0700`. Der reguläre Schlüssel gehört root und hat Modus `0600`. Verzeichnisse, Zertifikat und Schlüssel dürfen für Gruppe und andere nicht schreibbar sein. Vorhandene Zertifikate samt zugehörigem Schlüssel direkt referenzieren, wenn die Pfade diese Bedingungen erfüllen. Das Beispielverzeichnis ist für separat bereitgestellte TLS-Dateien gedacht. `password_file` kann weiterhin unter `/root` liegen.

## Shared Host mit bestehendem Remote-Agent

Vorab den vorgesehenen Cluster und die verfügbaren Ports prüfen.

```bash
pg_lsclusters
ss -ltn '( sport = :8081 or sport = :18443 )'
systemctl show -p FragmentPath -p DropInPaths -p User -p ExecStart -p MainPID \
  nginx.service roadmapper-agent.service roadmapper-local-agent.service roadmapper.service
```

Diese YAML als `/root/operator.yml` verwenden. Die Beispielwerte für PostgreSQL-Major-Version, DNS-Name, Listener-Adresse und TLS-Dateien durch die **bereits vorhandenen und freigegebenen** Werte ersetzen. Der DNS-Name muss vom Zielsystem und vom Browser auflösbar sein. Bei einer bestehenden IPv4-Adresse als Origin muss diese als IP-SAN eingetragen sein. Das Playbook legt keine DNS- oder hosts-Einträge an. Die Zeile `ca_file` nur bei privater CA ergänzen.

```yaml
host_mode: shared
origin: https://roadmapper.example.invalid:18443
web_port: 8081
postgresql:
  socket: /run/postgresql
  port: 5432
  major: 18
install_packages: false
local_agent: isolated
tls:
  mode: nginx_existing
  listen: 192.0.2.10
  certificate: /etc/ssl/REPLACE-WITH-EXISTING/fullchain.pem
  key: /etc/ssl/REPLACE-WITH-EXISTING/privkey.pem
  # ca_file: /etc/ssl/REPLACE-WITH-EXISTING/root-ca.pem
password_file: /root/roadmapper-password
```

| Ressource | Erwarteter Dienstname und Pfad |
| --- | --- |
| Web | `roadmapper.service` in `/etc/systemd/system`, Konto `roadmapper-web`, `/opt/roadmapper/current/bin/node /opt/roadmapper/current/dist/server.js`, Umgebung `/etc/roadmapper/database.env`, Backend `127.0.0.1:8081` |
| Lokaler Agent | `roadmapper-local-agent.service` in `/etc/systemd/system`, Konto und Gruppe `roadmapper-local-agent`, `/opt/roadmapper/current/bin/roadmapper-agent -config /etc/roadmapper/agent.json` |
| Registrierung und Laufzeit-Credential | Eigene UUID in `/etc/roadmapper/agent-id`, Registrierung in der neuen lokalen DB `roadmapper`, Token in `/etc/roadmapper/agent-token`, Laufzeitpfad `/run/credentials/roadmapper-local-agent.service/agent-token` |
| Spool und Workspace | `/var/lib/roadmapper-local-agent/spool` und `/var/lib/roadmapper-local-agent/workspaces/local` |
| Vorhandener Remote-Agent | `roadmapper-agent.service` unter `roadmapper-agent`, Binary `/opt/roadmapper-agent/current/bin/roadmapper-agent`, Konfiguration `/etc/roadmapper-agent/agent.json`. Dienst, PID, Registrierung und zugehörige Pfade bleiben erhalten. |
| HTTPS | `nginx.service` mit zusätzlichem Include `/etc/nginx/sites-enabled/roadmapper-install.conf` auf 18443. Der Installer prüft die Konfiguration und lädt Nginx neu. |

Prüfsumme, Bootstrap, Passwort, Vorprüfung und einmaliges Setup gemäß der Release-Anleitung ausführen. Vor und nach der Installation die systemd-Ausgabe vergleichen. Bei Nginx auch die Master-PID vor der Installation erfassen. Den Build- und Schema-Stand im Browser prüfen und einen HELPER im separaten Testprojekt auf dem lokalen Agent ausführen. Erwartet sind Konto `roadmapper-local-agent` und Workspace `/var/lib/roadmapper-local-agent/workspaces/local`. Vor und nach der Installation die freigegebenen fremden DB- und VHost-Prüfwerte vergleichen. Für die vorhandene Remote-Agent-Konfiguration genügt ein Prüfsummenvergleich ohne Ausgabe des Dateiinhalts.

### Rechte der Dienstkonten

Nach der Provisionierung gehört `/etc/roadmapper` `root:roadmapper-agent` und hat Modus `0710`, auch bei `umask 077`. Der Agent kann das Verzeichnis traversieren und `agent.json` sowie bei privater CA `agent-ca.pem` lesen. Beide Dateien gehören `root:roadmapper-agent` und haben Modus `0640`. Der Agent kann das Verzeichnis weder auflisten noch beschreiben. `agent-token`, `agent-id`, `install.json`, `database.env` und die internen Nginx-Konfigurationsdateien sind mit Modus `0600` für root reserviert.

Bei `local_agent: isolated` gelten dieselben Rechte mit der Gruppe `roadmapper-local-agent`.

Der systemd-Systemmanager liest `/etc/roadmapper/database.env` und übergibt die Umgebung an den Webdienst. Er lädt `/etc/roadmapper/agent-token` über `LoadCredential=` und stellt das Token dem Agent unter `/run/credentials/roadmapper-agent.service/agent-token` bereit. Der private Nginx-Master liest `nginx.conf` und den Site-Include als root. Beim vorhandenen Ubuntu-Nginx veröffentlicht der Installer den Site-Include unter `/etc/nginx/sites-enabled/roadmapper-install.conf`.

### Abgebrochene Installation

`/etc/roadmapper/install.json` bindet die Reservierung an die validierten Betreibereinstellungen und den SHA-256-Wert von `payload.tar.gz`. Nach einem Abbruch die Fehlermeldung, den Installationsstand, vorhandene Reservierungen und die Dienstzustände sichern. Das Setup kann eine reservierte Installation weder überschreiben noch fortsetzen. Keine Pfade, Konten, Rollen oder Sperren zur Umgehung der Prüfung entfernen. Für die nächste Neuinstallation ein anderes, freies Ziel wählen. Eingriffe am betroffenen Ziel separat mit dem Betreiber klären.

Für optionale CODE- und Restricted-REVIEW-Toolchains des lokalen Controller-Agents gilt die Anleitung im Installationspaket. [Agent-Toolchain](AGENT-TOOLCHAIN.md)

## Webdienst, Datenbank und MCP prüfen

Die Installation sichert die leere reservierte Datenbank vor der Initialisierung und prüft das vollständige Schema 076. Der Webdienst benötigt Lesezugriff auf Release-Metadaten, Migrationen und Prüfsummen. Nur die vorgesehene Eigentümerrolle legt das Schema an. Der Webdienst darf weder die unveränderlichen Validierungsbelege überschreiben noch dem MCP-Ereignisprotokoll beliebige Änderungen hinzufügen. Nach erfolgreicher Neuinstallation HTTPS-Login, Build-ID, `76/76`, Agent-Version 4.0.0 und einen neuen Pull der lokalen UUID prüfen.

Der MCP-Endpunkt läuft im Webdienst. Ohne eingerichteten Zugang liefert ein POST auf `/mcp` HTTP 401. Den optionalen MCP-Zugang erst nach erfolgreicher Prüfung der Installation einrichten. Einen privaten Bearer aus 32 zufälligen Bytes als Base64url ohne Padding erzeugen (43 Zeichen). Nur den SHA-256 des exakten Bearer-Texts ohne Zeilenumbruch unter `/var/lib/roadmapper/state/mcp.sha256` hinterlegen, als 64 kleine Hexzeichen mit optionalem abschließendem LF, reguläre Datei mit Eigentümer `roadmapper-web:roadmapper-web` und Modus 0600. Den Bearer ausschließlich über einen geschützten Kanal im Client hinterlegen. Keine Geheimnisse in Kommandozeilen, YAML oder Logs schreiben.

Als Administrator das Drop-in `/etc/systemd/system/roadmapper.service.d/80-mcp.conf` einrichten.

```ini
[Service]
Environment=ROADMAP_MCP_CREDENTIAL_FILE=/var/lib/roadmapper/state/mcp.sha256
```

Im Wartungsfenster `systemctl daemon-reload` und `systemctl restart roadmapper.service` ausführen. Die HTTPS-Origin mit Pfad `/mcp` im Client als Streamable HTTP einrichten. Initialisierung und `list_projects` mit gültigem Bearer prüfen, ohne Bearer weiterhin HTTP 401 erwarten. Die Voreinstellung **Confirm** verlangt für Operatoraktionen eine einmalige Bestätigung im Browser. Der lokale Agent benötigt keinen MCP-Bearer. Seine Anmeldung erfolgt separat über das Agent-Token.
