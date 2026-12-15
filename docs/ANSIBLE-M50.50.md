# M50.50 · Sicherung, Wiederherstellung und Release-Rollback

Die Werkzeuge verwenden das reservierte M50.20/M50.30-Layout unter Ubuntu 24.04 oder 26.04 auf amd64. Unterstützt sind `dedicated/nginx_private` und `shared/nginx_existing`, bei Shared auch mit `roadmapper-local-agent.service`. Die Profilgrenzen gelten für den lokalen Controller sowie den in seiner Reservierung eingetragenen Agent. Die V1-Installation mit eigener Proxy- und Agent-Release-Struktur verwendet weiterhin ihre V1-Werkzeuge.

## Paket vorbereiten

Mit dem geprüften Launcher recovery ausführen und ins ausgegebene Verzeichnis wechseln. Das ursprüngliche Installationsarchiv samt verifizierter Prüfsumme getrennt aufbewahren.

## Standalone-Sicherung

Im Wartungsfenster Adminzugriffe, direkte DB-Schreiber, Automationen und Bearbeitung der lokalen Repositories aussetzen. Das autorisierte Ziel muss dauerhaft, kanonisch und root-eigen (0700) sein, mit root-kontrollierten Eltern und ohne Überschneidung mit den Quellbäumen. Lokale Backups auf demselben Dateisystem sind ohne Rückfrage zulässig, auch automatisiert. Bei Verlust dieses Dateisystems können auch lokale Sicherungen verloren gehen. Die Warnung auf stderr blockiert den Lauf nicht. Eine unabhängige Kopie wird empfohlen. Ein anderer Mount oder Netzspeicher garantiert keine physische Trennung. Bei vorgesehenem Fremdmedium vor jedem Lauf dessen Einbindung prüfen. Die separate Retention verlangt weiterhin ein vom Root-Dateisystem verschiedenes dauerhaftes Dateisystem. Die Sicherung enthält private Daten einschließlich lokal gespeicherter Agent- und gegebenenfalls Codex-Zugangsdaten. Das Sicherungsmedium und der Transport benötigen Zugriffsschutz und Verschlüsselung durch den Betreiber.

```bash
ansible/recovery-local.sh backup /mnt/roadmapper-backups --tls-scope owned
# Optional, nur bei separatem Dateisystem
ansible/recovery-local.sh retention /mnt/roadmapper-backups 30
```

`owned` ist die ausdrückliche Zuordnung von Zertifikat und privatem Schlüssel zur einzelnen Installation. Beide Dateien müssen dann reguläre, kanonische, root-kontrollierte Dateien sein. Shared-PKI, Symlink-basierte ACME-Verzeichnisse oder extern verwaltete TLS-Dateien mit `--tls-scope external` behandeln und auf dem Ziel separat bereitstellen. Origin, Listener, Site-Definition und die installierte Agent-CA bleiben im Archiv. Der effektive MCP-Verifier unter `/etc/roadmapper` oder `/var/lib/roadmapper/state` wird automatisch geprüft und gesichert. Für eine separate Roadmapper-eigene Verifier-Datei den exakten Pfad mit `--mcp-verifier /pfad/zur/mcp.sha256` angeben. Der Client-Bearer verbleibt in der Verwaltung seines Inhabers.

Der Helper schließt die Web-Ingress-Unit und den dedizierten Proxy, prüft spät eingereihte Arbeit und stoppt anschließend den lokalen Agent. Offene Jobs, Git-/Abnahme-/Release-Aufgaben, ausstehende Bereinigungen, unbestätigte Spool-Einträge, verbliebene Prozesse, DB-Clients und Replikationszustand führen zur Ablehnung. Die Startsperren, die eigene DB-Verbindungssperre und der Spool-Lock decken die Kopierphase ab. Andere Nginx-Sites und fremde Units bleiben in Betrieb. Zwei Dateibaum- und Tabellenvergleiche erkennen Änderungen während der Sicherung. Ein Custom-Dump der reservierten DB, Git-Objekte, Refs, Worktree-Index und Arbeitsdateien einschließlich ruhender aktiver Revisionen, lokale Spools und Konfiguration bilden ein Tar-Archiv mit Manifest und Komponenten-SHA-256. Der Helper verifiziert den veröffentlichten Inhalt und meldet den äußeren SHA-256. Anmeldesitzungen werden aus Sicherheitsgründen beim Restore neu aufgebaut.

Die Agent-Grenze folgt der registrierten Identität und dem reservierten lokalen Workspace-Root. Der Manifestauszug nennt IDs externer Agents, Workspaces und Revisionen. Deren DB-Historie ist enthalten. Dateien außerhalb des lokalen Roots, fremde Datenbanken, fremde Nginx-Dateien, systemweite Zugangsdaten, separate Secret Stores und die historische Sammlung von Update-Dumps liegen außerhalb dieses Backups. Externe Git-Lifecycles und Agent-Spools benötigen einen eigenen abgestimmten Sicherungspunkt. Ein einzelnes Archiv begründet keine hostübergreifende Quieszenz. Spezialdateien, fremde Mounts, externe Git-Abhängigkeiten, ACLs und nicht unterstützte Links führen zum Abbruch. Ruhezustand und freier Platz sind vor großen Backups einzuplanen.

Für automatische Auswahl durch die Retention das Backup mit `--retention-managed` erstellen. Retention prüft die Komponenten und ihre Quellidentitäten. Das jüngste passende Archiv bleibt erhalten. Der Zeitabstand wird zum jüngsten verifizierten Archiv gemessen. Erst `retention … 30 --apply` entfernt fällige explizit verwaltete Archive.

## Getrennter Restore

Die Sicherung nur von der erwarteten Quelle übernehmen. Auf dem Ziel Ubuntu, Nginx, Git und die passende PostgreSQL-Major-Version mit lokalem Peer-Login bereitstellen. Im Shared-Profil wird ein bestehender Nginx mit geladenem passendem Sites-Include und einem freien Roadmapper-Listener benötigt. Der Zielcluster muss einen anderen System-Identifier haben. Die Zielmaschine braucht eine andere Machine-ID. Sie benötigt denselben kanonischen Dateipfad für die reservierten Verzeichnisse, damit DB- und Git-Worktree-Verweise gültig bleiben. DB-Socket und DB-Port dürfen abweichen. DB-Namen, Rollen, reservierte Pfade, Units, Drop-ins und Roadmapper-Site müssen frei sein. Elternpfade für eigene TLS-Dateien oder Verifier vorab bereitstellen. Ohne Zieloptionen bleibt die Origin gleich. Extern verwaltete TLS-Dateien müssen dann an den reservierten Pfaden für diese Origin gültig sein. Die Web-Unit verwendet die reservierte `database.env` als einzige EnvironmentFile-Direktive. Unit-spezifische Drop-ins können weitere direkte Environment-Werte wie den MCP-Verifier enthalten.

Bei Dedicated müssen `nginx.conf` und `site.conf` exakt den Installationsvorlagen entsprechen (0600). Zusätzliche Server, Listener oder Includes führen bereits vor der Zielanlage zum Abbruch. Die Bestätigungen binden die SHA-256 beider Zielkonfigurationen ein. Die Aktivierung prüft beide Dateien erneut. Dies gilt auch bei unveränderter Origin. Numerische IPv4-Hosts benötigen vier dezimale Oktette ohne führende Nullen.

### Netzwerkwechsel mit bestehendem Archiv

Für Dedicated und Shared alle fünf Optionen gemeinsam an beide Restore-Aufrufe anhängen.

~~~bash
--target-origin https://192.0.2.10 --target-listen 192.0.2.10 \
--target-certificate /etc/roadmapper-target-tls/fullchain.pem \
--target-key /etc/roadmapper-target-tls/server.key --target-ca /etc/roadmapper-target-tls/ca.pem
~~~

Die kanonische HTTPS-Origin bestimmt Host und Port, standardmäßig 443. Nur lokale IPv4-Ziele am gewählten Listener sind zulässig. Der Web-Port bleibt reserviert. Bei Shared braucht die Site einen separaten freien Nginx-Port. Der Preflight prüft lokale Adressen, Ports, SAN, Serverzweck, Gültigkeit, Vertrauenskette und Schlüssel. Die separat bereitgestellten PEM-Dateien bleiben auch bei Dedicated extern verwaltet. Nur reguläre root-eigene Dateien ohne Links unter root-kontrollierten Verzeichnissen verwenden, ohne Schreibrecht für Gruppe oder andere. Der Schlüssel benötigt 0600 und muss ohne Passwortabfrage ladbar sein. Zertifikatskette und CA dürfen nur öffentliche Zertifikate enthalten, die CA maximal 64 KiB. Keine parallelen PKI-, Nginx- oder DB-Änderungen während des Laufs. Archivierte eigene Quellzertifikate und Schlüssel werden privat verifiziert und bei Netzwerkwechsel nicht veröffentlicht. Für künftige Sicherungen mit extern verwalteter Ziel-PKI `--tls-scope external` wählen.

Vor Änderungen prüft der Helper die verwalteten Quellformate und die Spool-Quittungen. Auf der privaten Zielkopie passt er die Reservierung, `database.env`, `site.conf`, `agent.json`, `agent-ca.pem` und ausschließlich die Pull-URL in `spool/identity.json` an. Die CA-Kopie erhält root und die lokale Agent-Gruppe mit 0640. Individuell abweichende verwaltete Formate erfordern Prüfung. Benutzerinhalte, Git-Remotes, Workspace-Dateien, Jobtexte und Spool-Historie können weiterhin die frühere Adresse enthalten. Die DB-Spalte `agents.hostname` ist ein Registrierungsmerkmal. Der Agent baut die Verbindung anhand seiner lokalen Konfiguration auf. MCP verwendet die Web-Origin und den vorhandenen Verifier. Externe Clients und Agent-Hosts werden nicht umgestellt. Die neue Origin und den CA-Vertrauensanker für freigegebene Clients separat einrichten.

Restore und Aktivierung haben verschiedene Bestätigungstexte. Beide enthalten zusätzlich einen SHA-256 über die Zielreservierung einschließlich Listener, TLS-Pfaden, DB-Socket und Port sowie die TLS-Dateihashes und die gewählte CA-Quelle. Änderungen erfordern eine neue Prüfung. Die Aktivierung prüft die installierten Dateien und die weiterhin deaktivierten externen Registrierungen. Die Bestätigung attestiert die unabhängig geprüfte Quellsperre. Der Helper hat keinen Zugriff auf die Quelle.

### Unveränderte Origin

Auf dem Ziel zuerst den rein prüfenden Durchlauf starten. `backup` und `sha` sind Archivpfad und separat bestätigter SHA-256. `socket` bezeichnet den Ziel-Socket. Die Bestätigung bindet den konkreten Restore an Backup-ID, Machine-ID, Cluster-System-ID und Archiv-SHA-256.

```bash
umask 077
read -r -p 'Absoluter Archivpfad: ' backup
read -r -p 'Bestätigter Archiv-SHA-256: ' sha
read -r -p 'Absoluter Pfad zum Ziel-PG-Socket: ' socket
read -r -p 'Ziel-PG-Port: ' port
ansible/recovery-local.sh restore "$backup" "$sha" --socket "$socket" --port "$port"
read -r -p 'Ausdrücklich freigegebene Restore-Bestätigung: ' approval
ansible/recovery-local.sh restore "$backup" "$sha" --socket "$socket" --port "$port" --confirm "$approval"
```

Der Restore legt ausschließlich freie Ressourcen an, prüft DB-Tabellen, Migrationen, lokale Agent-Zuordnung, Git-Refs und Worktrees gegen das Archiv und lässt die Ziel-DB für reguläre Verbindungen gesperrt. `/var/lib/roadmapper` gehört `root:root` und erhält auch bei Umask 077 den Modus 0755. Der Helper prüft die darunterliegenden privaten Pfade mit den getrennten Dienstkonten. Der MCP-Verifier muss als Webkonto lesbar sein, ohne Gruppen- oder Sonstigenrechte. Externe Agent-Registrierungen werden auf der Kopie erst nach dem Integritätsvergleich deaktiviert. Die Ziel-Units bleiben bis zur gesonderten Aktivierung im privaten Halteverzeichnis. Bestehende Datenbanken und Zielpfade führen zum Abbruch. Manuelle Konfliktauflösung und destruktive Bereinigung erfordern eine eigene Autorisierung.

**Aktivierung ist ein eigener Eingriff.** Die gewählte Origin vorab in einer isolierten Zielumgebung ausschließlich zum Ziel auflösen. Die Quellsperre ist betriebliche Voraussetzung. Vor Eingabe der Bestätigung muss eine unabhängige Prüfung auf der autorisierten Quelle die wirksame Startsperre und den fehlenden Quellprozess belegen. Die registrierte UUID anhand der reservierten Konfiguration und des Agent-Inventars abgleichen. Auch eventuell separat gestartete Kopien dieser Identität müssen nachweislich ausgeschaltet und gesperrt sein. Quelle und Ziel dürfen dieselbe Identität nur nacheinander verwenden. Der Helper prüft die lokale Origin und bindet die ausdrückliche Bestätigung an das konkrete Ziel. Der Quellnachweis erfolgt separat. Bei einem Übungslauf die Quellsperre erst nach nachgewiesener Abschaltung des Ziel-Agents aufheben.

```bash
ansible/recovery-local.sh activate
read -r -p 'Bestätigung der Quellsperre und der isolierten Ziel-Origin: ' activation
ansible/recovery-local.sh activate --confirm "$activation"
```

Die Aktivierung prüft Zielidentität, unveränderte Historie und Agent-Konfiguration, lädt die restaurierten Units und gegebenenfalls die eigene Shared-Site, öffnet die DB und wartet auf HTTPS, Loopback-Login und einen neu authentifizierten Heartbeat derselben UUID. Für eine praktische Endprüfung mit dem eigenen Operator-Passwort anmelden, Git-Refs und Dateihashes vergleichen, einen Shell-HELPER in einem separaten Testprojekt ausführen und dessen Job-ID, Exit 0 und Ausgabe nachweisen. Beim nativen MCP mit dem separat verwalteten Bearer initialisieren und `list_projects` abfragen. Ohne Bearer HTTP 401 prüfen. Aktivierte Units werden bei Bedarf durch einen ausdrücklich autorisierten Betreiberaufruf dauerhaft enabled.

## Kompatibler Release-Rollback

Den aktuellen M50.30-Payload-SHA und den separat bestätigten SHA des ursprünglichen R3-Payloads angeben. Das alte Release muss lokal vorhanden und bytegleich mit dem Original sein. Innerhalb der unterstützten rc1-Release-Familie sind identische Migrationen mit identischem Inhalt und identische tatsächlich installierte Historie erforderlich. Ein Stand 020 kann auf einer DB 027 nicht anlaufen. Die Wartungsprozedur sichert die eigene DB vor dem Linkwechsel, prüft die Historie erneut und aktiviert das Ziel über den vorhandenen M50.30-Mechanismus. Schema und nach dem Update erfasste Daten bleiben erhalten.

```bash
read -r -p 'Aktiver M50.30-Payload-SHA-256: ' current_sha
read -r -p 'Absoluter Pfad zum ursprünglichen payload.tar.gz: ' original
read -r -p 'Bestätigter SHA-256 des ursprünglichen Payloads: ' original_sha
ansible/recovery-local.sh rollback "$current_sha" "$original" "$original_sha"
ansible/recovery-local.sh rollback "$current_sha" "$original" "$original_sha" --apply
```

Ein Wiederholungslauf prüft das bereits aktive Ziel live ohne Neustart. Nach einem Fehler ab Linkwechsel hält das Pending-Journal weitere Läufe an. Journal, Dump-SHA, Release-Link, Reservierung, Historie, DB-Verbindungslimit und Unit-Status prüfen. Die DB wird beim Rollback nie aus einem Dump eingespielt.

## Fehler und Wiederaufnahme

Stand-alone-Sicherung und Release-Rollback teilen die lokale Sperre mit der Ansible-Installation. Ein sauber beendeter Backupfehler öffnet den ursprünglichen Stand wieder und prüft dessen Heartbeat. Nach einem harten Abbruch bleibt die Quellphase in `/etc/roadmapper/update-pending.json` und im zugehörigen Journal unter `/var/lib/roadmapper/updates/` nachvollziehbar.

Bei Fehlern während der Aktivierung sperrt der Helper die eigene DB wieder und prüft das Verbindungslimit sowie den Abfluss bestehender DB-Verbindungen. Er stoppt die bereits zum Start angeforderten eigenen Units und prüft deren Zustand. Im Shared-Profil zieht er ausschließlich die selbst exklusiv veröffentlichte Site zurück, wenn Gerät, Inode und Datei-SHA-256 übereinstimmen. Er validiert die verbleibende Nginx-Konfiguration, lädt den laufenden Nginx neu und wartet, bis der reservierte Listener wieder frei ist. Ein Reload im Shared-Profil setzt ein Wartungsfenster ohne parallele Änderungen der Nginx-Konfiguration voraus. Ein ungeprüfter oder ersetzter Pfad wird zur manuellen Untersuchung belassen.

Das private Journal `/var/lib/roadmapper/restore-pending.json` bleibt bei jedem Fehler erhalten. `activation failed offline` dokumentiert erfolgreich geprüfte Rücknahme, `activation recovery unverified` nennt die offenen Prüfungen. Nach Prozessabbruch kann `activation in progress` stehen bleiben. In allen drei Fällen bleiben die Quellsperre und die Isolierung des Ziels bestehen. Folgende Befunde auf dem Ziel erheben, bevor ein weiterer Eingriff autorisiert wird.

1. Journal samt Backup-ID, Cluster-System-ID, Phase und gegebenenfalls Site-Gerät, Inode und SHA-256 privat sichern. Zielreservierung und Release-Link mit dem Journal abgleichen. Den tatsächlichen Zustand der eigenen Units und cgroups, das DB-Verbindungslimit und verbliebene DB-Clients erheben.
2. Im Shared-Profil `nginx -t`, die Site-Datei, den Listener mit `ss -ltnp` und einen bestehenden fremden VHost separat prüfen. Falls der Pfad ersetzt wurde oder der Listener belegt bleibt, Besitz und geladene Konfiguration mit dem Nginx-Betreiber klären. Eine manuelle Rücknahme und ein erneuter Reload brauchen dessen Freigabe und einen anschließenden Listener- und VHost-Test.
3. Für eine Wiederholung einen ausdrücklich freigegebenen, sauberen getrennten Zielstand verwenden. Für eine Wiederaufnahme am bestehenden Ziel zuerst gesondert entscheiden, wie Ziel-Units, DB und eventuelle Schreibvorgänge nach dem Öffnen behandelt werden. Das Journal bis dahin erhalten. Der Helper sperrt weitere Aktivierungsversuche in diesen Phasen und überschreibt beim erneuten Restore keine belegten Ressourcen.
