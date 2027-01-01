# Roadmapper – Human-directed, AI-powered software development.

**Brosoft Roadmapper V4.0.0 Recore · PostgreSQL-Schema 076**

Du beschreibst ein Softwareziel mit seinen Prüfkriterien und entscheidest, welche Änderungen übernommen werden. Roadmapper verbindet den Plan mit Git-Arbeitsbereichen, ausführbaren Jobs und den Belegen der Prüfung. Die Weboberfläche und der native MCP-Zugang greifen auf denselben Projektstand zu. Für KI-Aufträge benötigst du einen eingerichteten Executor mit der passenden Anmeldung.

[Release Notes](RELEASE-NOTES.md) · [Neuinstallation](#schnellinstallation-v400) · [Sicherung](#sicherung-und-wiederherstellung) · [Milestone-Jobs](#milestone-jobs-und-validierung) · [MCP](#mcp-und-freigaben)

Die Dateien für die Neuinstallation findest du im [GitHub-Release v4.0.0](https://github.com/olllowitsch/roadmapper-public/releases/tag/v4.0.0). Prüfe vor dem Start die SHA-256-Prüfsumme des Launchers anhand eines unabhängig bestätigten Werts.

## Schnellinstallation (V4.0.0)

V4.0.0 ist **ausschließlich für eine Neuinstallation** vorgesehen. Verwende ein freies Ziel. Das Setup weist bestehende Installationen zurück, auch bei derselben Version. Bestehende Daten, Reservierungen und Sperren unverändert lassen.

Diese Anleitung richtet eine **frische dedizierte Ubuntu 26.04 LTS-VM (amd64)** ein. Das Release enthält die Webanwendung, Node.js, den lokalen Agent, Ansible und die benötigten Python-Wheels. Ein Entwicklungsrechner, npm, Go oder ein Git-Checkout sind nicht erforderlich.

Du brauchst Root-Zugriff, systemd, System-Python 3.14, eine feste lokale IPv4-Adresse, freien Speicherplatz, synchronisierte Systemzeit, HTTPS-Zugang zu GitHub und den Ubuntu-Paketquellen sowie ein für den Host gültiges TLS-Zertifikat. PostgreSQL 18, Nginx und fehlende Systempakete darf der Installer auf der dedizierten VM einrichten. Für eine Neuinstallation auf einem gemeinsam genutzten Host gelten die [Voraussetzungen des Shared-Profils](docs/ANSIBLE-M50.20.md).

### 1. Release herunterladen

Mit `sudo -i` eine Root-Shell öffnen und die folgenden Schritte darin ausführen. Den SHA-256-Wert des Launchers aus einem unabhängig bestätigten Freigabebeleg verwenden (das Release listet ihn ebenfalls). Bei einer abweichenden Prüfsumme nicht fortfahren.

```bash
set -eu
umask 077
apt-get update
apt-get install -y python3-venv curl ca-certificates openssl

repo=olllowitsch/roadmapper-public
tag=v4.0.0
dir=$(mktemp -d /root/roadmapper-release.XXXXXXXX)
cd "$dir"
curl --fail --show-error --location --proto '=https' --proto-redir '=https' \
  "https://github.com/$repo/releases/download/$tag/roadmapper.py" -o roadmapper.py
read -r -p 'Bestätigter Launcher-SHA-256: ' pin
printf '%s  roadmapper.py\n' "$pin" | sha256sum --strict -c -
rm_release() { python3 -I "$dir/roadmapper.py" --repo "$repo" --tag "$tag" "$@"; }
rm_release bootstrap
```

Der Launcher lädt und überprüft das Installationsarchiv sowie dessen interne Prüfsummen und erzeugt eine private Ansible-Umgebung.

### 2. Host und Anmeldung konfigurieren

Im Beispiel wird der HTTPS-Port 18443 verwendet. Ersetze die Beispiel-IP 192.0.2.10 durch die tatsächliche feste IPv4-Adresse. Verwende ein vorhandenes gültiges Zertifikat samt Schlüssel und gegebenenfalls privater CA. Für eine reine LAN-Testinstallation kannst du alternativ eine [lokale CA mit OpenSSL erstellen](#optionales-tls-f%C3%BCr-eine-lan-test-vm).

Lege die Datei `/root/operator.yml` mit Modus 0600 an.

```yaml
host_mode: dedicated
origin: https://192.0.2.10:18443
web_port: 8081
postgresql:
  socket: /run/postgresql
  port: 5432
install_packages: true
tls:
  mode: nginx_private
  listen: 192.0.2.10
  certificate: /etc/roadmapper-install-tls/fullchain.pem
  key: /etc/roadmapper-install-tls/key.pem
  ca_file: /etc/roadmapper-install-tls/ca.pem
password_file: /root/roadmapper-password
```

Bei einer öffentlich vertrauenswürdigen Zertifikatskette die Zeile `ca_file` weglassen und die tatsächlichen Zertifikatspfade verwenden. Wähle selbst ein nicht leeres UTF-8-Passwort mit höchstens 256 Bytes ohne CR, LF oder NUL. Die folgende Eingabe bleibt verborgen und die YAML enthält nur den Dateipfad.

```bash
test ! -e /root/roadmapper-password && test ! -L /root/roadmapper-password || exit 1
IFS= read -r -s -p 'Roadmapper-Operator-Passwort: ' password
printf '\n'
test -n "$password"
printf '%s' "$password" > /root/roadmapper-password
unset password
chmod 600 /root/roadmapper-password /root/operator.yml
```

### 3. Installieren und anmelden

Prüfe zuerst die Auswahl. Führe die zweite Zeile erst bei erfolgreicher Prüfung und freigegebenem Ziel in derselben Root-Shell aus.

```bash
rm_release setup --operator /root/operator.yml
rm_release setup --operator /root/operator.yml --apply
```

Der Aufruf mit `--apply` prüft die Auswahl erneut, installiert Controller, Datenbank, Proxy und lokalen Agent und initialisiert die leere Datenbank mit den SQL-Dateien 001–076. Nach erfolgreicher Installation die Adresse aus `origin` im Browser öffnen und sich mit dem zuvor gewählten Passwort anmelden. Bei privater CA muss der Browser dieser CA vertrauen.

Prüfe in Roadmapper die Version 4.0.0, die Build-ID, den Status `Up to date (76/76)` und den verbundenen lokalen Agenten mit aktuellem Heartbeat. Erstelle ein Projekt mit Workspace und einem ersten Checkpoint. Ein einfacher Shell-HELPER mit `printf 'installation-ok\n'` eignet sich als erster Funktionstest.

Nach erfolgreichem Setup die temporäre Passwortdatei sicher entfernen. Bei einem Abbruch nach der Reservierung das Ziel unverändert lassen und die [Hinweise zur Fehleranalyse](docs/ANSIBLE-M50.20.md#abgebrochene-installation) beachten.

### 4. KI-Entwicklung einrichten

Für echte CODE- und REVIEW-Aufträge benötigt der Agent zusätzlich eine passende Toolchain (z. B. Codex CLI) und eine persönliche Anbieteranmeldung. Die [Agent-Toolchain-Anleitung](docs/AGENT-TOOLCHAIN.md) beschreibt die Einrichtung, eine modellfreie Vorprüfung und die Anmeldung im effektiven Agent-Home. KI-Zugangsdaten gehören nicht ins Git-Repository. Für zusätzliche Ausführungsorte kannst du einen [externen Agenten](docs/ANSIBLE-M50.40.md) einrichten. Die [Offline-Testumgebung mit optionalem PostgreSQL-Broker](docs/TESTUMGEBUNG.md) benötigt einen separat autorisierten Testhost.

### Optionales TLS für eine LAN-Test-VM

Nur für eine frische private Test-VM ohne vorhandene PKI. Die eigene CA ist nicht öffentlich vertrauenswürdig. Ihren öffentlichen Teil (`ca.pem`) auf dem Client ausdrücklich als vertrauenswürdig einrichten. Den privaten CA-Schlüssel geschützt aufbewahren. Nicht auf einer bestehenden PKI oder über vorhandenen Schlüsseln ausführen.

```bash
read -r -p 'Feste IPv4-Adresse der Test-VM: ' ip
test ! -e /etc/roadmapper-install-tls
test ! -e /root/roadmapper-local-ca.key
test ! -e /root/roadmapper-server.csr
test ! -e /root/roadmapper-server.ext
install -d -m 0700 /etc/roadmapper-install-tls
cd /etc/roadmapper-install-tls
openssl req -x509 -newkey rsa:3072 -nodes -days 3650 \
  -keyout /root/roadmapper-local-ca.key -out ca.pem \
  -subj '/CN=Roadmapper LAN Test CA' \
  -addext 'basicConstraints=critical,CA:TRUE' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign'
openssl req -new -newkey rsa:3072 -nodes -keyout key.pem \
  -out /root/roadmapper-server.csr -subj "/CN=$ip"
printf 'subjectAltName=IP:%s\nextendedKeyUsage=serverAuth\nbasicConstraints=critical,CA:FALSE\n' "$ip" \
  > /root/roadmapper-server.ext
openssl x509 -req -in /root/roadmapper-server.csr -CA ca.pem \
  -CAkey /root/roadmapper-local-ca.key -CAcreateserial \
  -days 365 -out fullchain.pem -extfile /root/roadmapper-server.ext
chmod 600 key.pem /root/roadmapper-local-ca.key
cd "$dir"
```

In Schritt 2 dieselbe IP-Adresse für Origin und Listener verwenden. Niemals TLS-Prüfungen deaktivieren.

## Sicherung und Wiederherstellung

Mit `rm_release recovery` in der vorbereiteten Root-Shell die geprüften Werkzeuge entpacken. Vor der ersten produktiven Arbeit eine [Vollsicherung von 4.0.0 mit Schema 076](docs/ANSIBLE-M50.50.md) im Wartungsfenster erstellen und die Wiederherstellung auf einem getrennten, isolierten Ziel prüfen. Das Archiv enthält vertrauliche Daten. Externe Workspaces, Agenten und extern verwaltete TLS-Dateien benötigen eigene Sicherungen. Vor der separat zu bestätigenden Aktivierung musst du unabhängig nachweisen, dass die Quelle gesperrt ist. Dieselbe Agent-Identität darf nur einmal aktiv sein.

## Milestone-Jobs und Validierung

1. Im Projekt die Produktversion und einen Git-Workspace mit Agent festlegen. Im Milestone pro Checkpoint Titel, Anforderung und praktische Prüfanweisung eintragen. **Development** zeigt die ausgewählten Revisionen. Beim Start friert Roadmapper den gemeinsamen Plan ein. Für neue Aufträge benötigt der Agent `accept_milestone_run`. CODE und REVIEW prüfen vor der Reservierung die Testumgebung über `accept_test_probe`.
2. Der primäre CODE-Job bearbeitet den Milestone im gemeinsamen Worktree. **Jobs** zeigt die einzelnen Aufträge, ihre Ausgaben und Ergebnisse. Jeder Job hat eine eigene Sitzung. Git-Branch und Worktree tragen die Lauf-ID. **Pause** lässt den laufenden Schritt auslaufen, **Stop** fordert seinen Abbruch an. Beim Fortsetzen bleibt die Lauf-ID erhalten.
3. VALIDATE prüft den vollständigen Git-Kandidaten. Unter **Result** findest du die Zusammenfassung, je Checkpoint Status und Beleg, die Befunde und getrennte Verbesserungsvorschläge. **Original JSON** zeigt die Antwort. In **Development → Validation history** kannst du frühere Versuche und ihre Kandidaten vergleichen.
4. Über **Correct** kannst du eine gemeinsame Korrektur beauftragen. Danach wird der gesamte Stand erneut geprüft. **Add to backlog** übernimmt einen ausgewählten Vorschlag einmalig. Ein unabhängiges REVIEW kann die Entscheidung ergänzen.
5. Mit **Accept** entscheidest du persönlich über alle beteiligten Checkpoints zusammen. Auch ein vollständig bestandener Bericht erteilt keine Freigabe. Die Entscheidung bleibt bei FAIL, BLOCKED oder OPEN möglich. Lauf, Generation und Git-Kandidat müssen zur Entscheidung passen. Erst die bestätigte Git-Integration setzt die Checkpoints auf Accepted.

Für neue Pläne mit `validation_report_version: 1` und `validation_unit: "checkpoint"` enthält die Antwort `candidate` (HEAD und Tree), `session_ref`, `summary`, `criteria`, `findings` und `suggestions`. Pro Ergebnis stehen in `criteria` die eingefrorene ID, `status` und ein aussagekräftiger Beleg in `evidence`. PASS bedeutet bestanden, FAIL eine festgestellte Abweichung, BLOCKED eine verhinderte Prüfung und OPEN eine offene Bewertung. Fehlende Ergebnisse bleiben OPEN. Fremde oder doppelte IDs und leere Belege machen den Bericht ungültig. Befunde nennen betroffene Checkpoints, Problem, soweit bekannt Ursache und Empfehlung. Die Software prüft Struktur und Zuordnung. Das fachliche Urteil fällt VALIDATE.

## MCP und Freigaben

Der Webdienst stellt den nativen Endpunkt `/mcp` über dieselbe HTTPS-Origin bereit. Ohne eingerichteten Verifier und gültigen Bearer antwortet er mit HTTP 401. Die [Installationsprofile](docs/ANSIBLE-M50.20.md) beschreiben die separate Einrichtung. Mit einem authentifizierten MCP-Client initialisieren, über `cmdAsRoadmapper` mit `list` und `describe` verfügbare Aktionen, Berechtigungen und Argumente ansehen. Für den ersten Lesezugriff kannst du `cmdAsRoadmapper` so aufrufen.

```json
{"mode":"execute","action":"list_projects","args":{}}
```

`get_development_run` liefert die Lauf-ID als `id`. Für `list_jobs` brauchst du `project_id` und diese ID als `milestone_run_id`. Mit der zusätzlichen `job_id` liefert `get_job_result` das Ergebnis und bei einem gültigen VALIDATE-Versuch den strukturierten Bericht in `validation_report`.

Nur der angemeldete Betreiber ändert unter **General Settings → MCP** den Modus für Operatoraktionen.

| Modus | Wirkung |
| --- | --- |
| Confirm (Vorgabe) | Der Client stellt mit `request_approval` eine Anfrage. Nach deiner Bestätigung im Browser verwendet er bei `execute` dieselben Argumente, `confirm=true` und die `request_id`. Die Freigabe ist an Sitzung, Zugang und Argumente gebunden und beim Ausführungsversuch verbraucht. Über `/operator-approvals` kannst du offene Anfragen ablehnen oder Freigaben widerrufen. |
| Permit | Der authentifizierte Client darf eine konkret vom Betreiber beauftragte Aktion mit `confirm=true` ohne weiteren Browserdialog ausführen. Der Dienst kann die Personen hinter einem geteilten Zugang nicht unterscheiden. |
| Deny | Operatoraktionen über MCP sind gesperrt. Die Weboberfläche bleibt verfügbar. |

Die Einstellung gilt für die gesamte Instanz. Ein Moduswechsel verwirft offene Anfragen und ungenutzte Freigaben. Coding-Agenten dürfen die eigene Arbeit nie selbst abnehmen. Kein Modus hebt fachliche Sperren auf. Anmelden, Agent-Geheimnisse ausgeben und den Modus wechseln bleiben dem Browser vorbehalten.

## Dokumentation und Downloads

- [Vorgesehenes Release-Ziel](https://github.com/olllowitsch/roadmapper-public/releases) und [Änderungen in V4.0.0](RELEASE-NOTES.md)
- [Neuinstallation, externer Agent, Backup und Recovery](docs/ANSIBLE-M50.60.md)
- [Installationsprofile](docs/ANSIBLE-M50.20.md)
- [Agent-Toolchain](docs/AGENT-TOOLCHAIN.md) und [Testumgebung](docs/TESTUMGEBUNG.md)

## Quellcode, Verifikation und Lizenz

Der Launcher verwendet diese drei Pakete.

- `roadmapper-install-4.0.0-linux-amd64.tar.gz`
- `roadmapper-agent-ansible-4.0.0-linux-amd64.tar.gz`
- `roadmapper-recovery-4.0.0-linux-amd64.tar.gz`

Hinzu kommen `roadmapper.py`, `SHA256SUMS`, der geprüfte Quellstand `source.tar.gz` sowie `SOURCE.sha256`, `SOURCE-BINDING.json` und `FINAL.sha256`. Nach Entpacken des Quellarchivs im Verzeichnis `source` mit `sha256sum --strict -c ../SOURCE.sha256` prüfen. Der Launcher bindet Repository, Tag und Archivhashes. `SOURCE-BINDING.json` verbindet Version, Schema und Ziel mit den SHA-256-Werten von Quellarchiv und Dateiliste. `FINAL.sha256` setzt für die drei Pakete, den Launcher und `SHA256SUMS` das Unterverzeichnis `releases/v4.0.0/` voraus.

Für einen Quellbuild auf Linux amd64 sind Node.js 24, npm 11, Go 1.27.4, Python 3 und GNU tar erforderlich. Die Lockdateien legen die npm- und Wheel-Eingaben fest.

Die eigenen Komponenten stehen unter der [MIT-Lizenz](LICENSE). Hinweise zu Abhängigkeiten und deren Weitergabebedingungen stehen in [THIRD-PARTY.md](THIRD-PARTY.md), [NPM-NOTICES.txt](NPM-NOTICES.txt) und [WHEEL-NOTICES.txt](WHEEL-NOTICES.txt).

[Quellbezug und Weitergabe von Ansible Core 2.21.7](THIRD-PARTY.md) · [Unverändertes Quellarchiv](https://files.pythonhosted.org/packages/fa/20/53fea2e485ba90826c7bae400ce764a88c94fda06b756c599250e8d2e9d7/ansible_core-2.21.7.tar.gz) · SHA-256 `59befcde2782d45f69a47bee3d4451aa4d919be3fc83e97a4c4a334db62c6337`.
