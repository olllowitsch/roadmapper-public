# Gemeinsame Offline-Testumgebung

Das Installationspayload enthält den Testumgebungsmanager, den
Policy-Entwurf und den Installer. Auf einem ausdrücklich dafür vorgesehenen
Linux-Testhost die isolierte Laufzeit und deren vertrauenswürdige Werkzeuge
zuerst vorbereiten. Die Policy enthält Beispielpfade für Node, npm, Go,
Python, PostgreSQL 16 und ein separat bereitgestelltes Chromium-/Playwright-Bundle.
Diese Werkzeuge werden durch den Manager-Installer nicht installiert.

Aus dem geprüften Payload lässt sich der Manager mit
`scripts/install-test-environment.sh --check` prüfen und im freigegebenen
Wartungsfenster mit `scripts/install-test-environment.sh` installieren.
Der Installer verwendet standardmäßig `/usr/local/lib/roadmapper-isolated/v1`
und behält eine vorhandene Betreiber-Policy bei. Pfade, Eigentümer,
Registry-Auswahl und Runtime-Freigaben vor dem ersten Auftrag prüfen.

Der Manager trennt Vorbereitung und Offline-Ausführung. Bei der Vorbereitung
werden Eingaben und Pakete an den konkreten Kandidaten gebunden. Die
Offline-Ausführung verwendet nur vorbereitete Eingaben. npm-Lifecycle-Skripte
bleiben gemäß der Beispiel-Policy gesperrt. Projekte ohne bereitgestellte
Laufzeit oder zugelassene Fixture melden den fehlenden Nachweis. Die
verwaltete Isolation benötigt die passende Host- und Runner-Konfiguration.

## Optionaler PostgreSQL-Broker für development-db

Für den normalen Controllerbetrieb ist kein Testdatenbank-Broker nötig. Nur auf einem separaten, dafür autorisierten Entwicklungs- und Testhost mit primärem Git-Workspace, freigegebenem Development-Profil und vorbereitetem PostgreSQL 16 einsetzen. Die Testdatenbank und die Roadmapper-Anwendungsdatenbank getrennt halten.

- Aus dem geprüften V4-Payload `scripts/administrative-test-db.py` als `/opt/roadmapper-test-db/administrative-test-db.py` und `config/roadmapper-test-db.service` als gesonderte systemd-Unit bereitstellen. Programm und Konfiguration administrativ verwalten und vor Schreibzugriff des Agenten und des Testcodes schützen. Brokerkonto `roadmapper-test-db` und Agentenkonto trennen. Zugriff auf den Socket über die Gruppe `roadmapper-test-submit` nur dem zugelassenen Agenten gestatten.
- Die PostgreSQL-Wartungsrolle `roadmapper_test_admin` benötigt LOGIN, CREATEDB, CREATEROLE, Lesezugriff auf `pg_hba_file_rules` und EXECUTE für die gleichnamige Funktion. Keine Superuser-Rechte vergeben. Die ersten drei wirksamen Regeln der `pg_hba.conf` müssen exakt die unten gezeigten Peer- und Ablehnungsregeln für Testrollen sein. Die Regeln der Wartungsrolle ebenfalls vor allgemeinen Anwendungsregeln konfigurieren. Die folgenden Beispiele setzen die Wartungsdatenbank `postgres` voraus.
- In `/etc/roadmapper-test-db/host.json` die feste `agent_uid`, `agent_id`, den `control_socket` (üblicherweise `/run/roadmapper-test-db/broker.sock`), `postgres_socket_dir`, optional `port`, `maintenance_db`, `maintenance_role` und `workspaces` als Zuordnung von Workspace-UUIDs zu freigegebenen Rollen aus `code`, `base`, `candidate` setzen. Den Socket als `test_db_broker` in der administrativen Agent-Konfiguration eintragen. Der Broker bindet neue Aufträge an `milestone_run_id`, ältere an `revision`. Beide Felder zusammen sind unzulässig.

```text
# pg_hba.conf
local sameuser /^rmtest_[0-9a-f]{32}$ peer map=roadmapper_test_peer
local all      /^rmtest_[0-9a-f]{32}$ reject
host  all      /^rmtest_[0-9a-f]{32}$ all reject
local postgres roadmapper_test_admin peer map=roadmapper_test_admin
local /^rmtest_[0-9a-f]{32}$ roadmapper_test_admin peer map=roadmapper_test_admin

# pg_ident.conf
roadmapper_test_admin roadmapper-test-db roadmapper_test_admin
roadmapper_test_peer  roadmapper-test-db /^rmtest_[0-9a-f]{32}$
```

Nach dem autorisierten Reload die wirksamen Regeln prüfen. Bei aktiviertem TCP muss der Broker die Ablehnung auch über Loopback nachweisen können. Für jeden Lauf legt er eine kurzlebige Testdatenbank mit eigener Rolle an. Vor der ersten Nutzung die Bereitschaftsprobe, den verweigerten Fremdzugriff und die Bereinigung nach Erfolg und Abbruch prüfen. Erst nach bestätigten Agent-Pulls und erfolgreicher Probe in einem eigens dafür vorgesehenen Testprojekt Aufträge zulassen. Diese Prüfungen begründen keine Freigabe für echte Projektdaten.
