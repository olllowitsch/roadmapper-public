# Roadmapper

**Roadmapper ist eine webbasierte Entwicklungsumgebung für KI-gestützte Softwareprojekte.** Es verbindet eine strukturierte Roadmap mit ausführbaren Entwicklungsaufträgen, unabhängigen Reviews und nachvollziehbaren Git-Änderungen. Du bestimmst das Ziel und entscheidest über die Abnahme; Roadmapper organisiert die Arbeit der lokalen Coding-Agents.

## Was kann Roadmapper?

- Projekte in Milestones und überprüfbare Checkpoints unterteilen.
- CODE-, REVIEW- und HELPER-Aufträge erstellen, starten und mit Live-Ausgabe verfolgen.
- Externe oder lokale Agents mit eigenen Git-Workspaces und Ausführungsprofilen zuordnen.
- Änderungen in getrennten Git-Worktrees entwickeln, testen, korrigieren und nach Abnahme integrieren.
- KI-Executor, Modelle, Reasoning-Einstellungen, Sessions und Quota-Schutz konfigurieren.
- Entwicklungsabläufe manuell steuern oder begrenzte automatische Workflows mit Checkpoint- und Milestone-Reviews verwenden.
- Projekte und Aufträge über die Weboberfläche und den nativen MCP-Zugang verwalten.

Roadmapper ist kein eigener KI-Dienst. Für KI-Aufträge wird ein unterstützter Executor mit entsprechender Anmeldung benötigt. Ein lokaler Agent wird bei der Controller-Installation bereits eingerichtet.

## Schnellinstallation (V3.0.0)

Die folgende Anleitung richtet eine **frische dedizierte Ubuntu 26.04 LTS-VM (amd64)** ein. Das Release enthält die Webanwendung, Node.js, den lokalen Agent, Ansible und die benötigten Python-Wheels. Ein Entwicklungsrechner, npm, Go oder ein Git-Checkout sind nicht erforderlich.

Du brauchst Root-Zugriff, eine feste lokale IPv4-Adresse, freien Speicherplatz, synchronisierte Systemzeit, HTTPS-Zugang zu GitHub und den Ubuntu-Paketquellen sowie ein für den Host gültiges TLS-Zertifikat. PostgreSQL 18, Nginx und fehlende Systempakete darf der Installer auf der dedizierten VM einrichten. Für eine bestehende gemeinsam genutzte Installation siehe die [vollständige Installationsanleitung](docs/ANSIBLE-M50.60.md).

### 1. Release herunterladen

In einer Root-Shell ausführen. Den SHA-256-Wert des Launchers aus einem unabhängig bestätigten Freigabebeleg verwenden (das Release listet ihn ebenfalls). Bei einer abweichenden Prüfsumme nicht fortfahren.

```bash
sudo -i
set -eu
umask 077
apt-get update
apt-get install -y python3-venv curl ca-certificates openssl

repo=olllowitsch/roadmapper-public
tag=v3.0.0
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

Lege `/root/operator.yml` an:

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

Bei einer öffentlich vertrauenswürdigen Zertifikatskette die Zeile `ca_file` weglassen und die tatsächlichen Zertifikatspfade verwenden. Das Passwort wird privat eingegeben und nicht in der YAML gespeichert:

```bash
read -r -s -p 'Roadmapper-Operator-Passwort: ' password
printf '\n'
test -n "$password"
printf '%s' "$password" > /root/roadmapper-password
unset password
chmod 600 /root/roadmapper-password /root/operator.yml
```

### 3. Installieren und anmelden

In derselben Root-Shell:

```bash
rm_release setup --operator /root/operator.yml
rm_release setup --operator /root/operator.yml --apply
```

Der erste Aufruf prüft die Einstellungen; der zweite installiert Controller, Datenbank, Proxy und lokalen Agent. Nach erfolgreicher Installation die Adresse aus `origin` im Browser öffnen und sich mit dem zuvor gewählten Passwort anmelden. Bei privater CA muss der Browser dieser CA vertrauen.

Prüfe in Roadmapper die Version 3.0.0, den Systemstatus und den verbundenen lokalen Agent. Erstelle ein Projekt mit Workspace und einem ersten Checkpoint. Ein einfacher Shell-HELPER mit `printf 'installation-ok\n'` eignet sich als erster Funktionstest.

Nach erfolgreichem Setup die temporäre Passwortdatei entfernen und die Zeile `password_file` für spätere Wiederholungen aus der YAML entfernen, wie in der [Installationsanleitung](docs/ANSIBLE-M50.60.md) beschrieben.

### 4. KI-Entwicklung einrichten

Für echte CODE- und REVIEW-Aufträge benötigt der Agent zusätzlich eine passende Toolchain (z. B. Codex CLI) und eine persönliche Anbieteranmeldung. Die [Agent-Toolchain-Anleitung](docs/AGENT-TOOLCHAIN.md) beschreibt die Einrichtung, eine modellfreie Vorprüfung und die Anmeldung im effektiven Agent-Home. KI-Zugangsdaten gehören nicht ins Git-Repository.

### Optionales TLS für eine LAN-Test-VM

Nur für eine frische private Test-VM ohne vorhandene PKI. Die eigene CA ist nicht öffentlich vertrauenswürdig; ihren öffentlichen Teil (`ca.pem`) auf dem Client ausdrücklich als vertrauenswürdig einrichten. Den privaten CA-Schlüssel geschützt aufbewahren. Nicht auf einer bestehenden PKI oder über vorhandenen Schlüsseln ausführen.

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

## Dokumentation und Downloads

- [Aktuelles Release v3.0.0](https://github.com/olllowitsch/roadmapper-public/releases/tag/v3.0.0)
- [Installation, Update, Agent, Backup und Recovery](docs/ANSIBLE-M50.60.md)
- [Installationsprofile](docs/ANSIBLE-M50.20.md)
- [Agent-Toolchain](docs/AGENT-TOOLCHAIN.md) und [Testumgebung](docs/TESTUMGEBUNG.md)

V3.0.0 verwendet PostgreSQL-Schema 061. Der dokumentierte Controller-Updatepfad unterstützt ausschließlich den verwalteten internen V3-Ausgangsstand auf Schema 061 bzw. die identische Wiederholung. Vor der Registrierung zusätzlicher Agents die Updategrenzen in der Anleitung beachten. V2 und nicht unterstützte Quellstände nicht mit dem V3-Updater überschreiben.

## Quellcode, Verifikation und Lizenz

Die Release-Assets umfassen Installations-, Update-, Agent- und Recovery-Archive, `roadmapper.py`, `SHA256SUMS`, den geprüften Quellstand `source.tar.gz` sowie `SOURCE.sha256`, `SOURCE-BINDING.json` und `FINAL.sha256`. Nach Entpacken des Quellarchivs im Verzeichnis `source` mit `sha256sum --strict -c ../SOURCE.sha256` prüfen. Der Launcher bindet Tag und Archivhashes; ihn vor Ausführung unabhängig verifizieren.

Für einen Quellbuild auf Linux amd64 sind Node.js 24, npm 11, Go 1.27.4, Python 3 und GNU tar erforderlich. Die Lockdateien legen die npm- und Wheel-Eingaben fest.

Eigene Komponenten: [MIT-Lizenz](LICENSE). Abhängigkeiten und deren Weitergabebedingungen: [THIRD-PARTY.md](THIRD-PARTY.md), [NPM-NOTICES.txt](NPM-NOTICES.txt) und [WHEEL-NOTICES.txt](WHEEL-NOTICES.txt).

[Quellbezug und Weitergabe von Ansible Core 2.21.7](THIRD-PARTY.md) · [Unverändertes Quellarchiv](https://files.pythonhosted.org/packages/fa/20/53fea2e485ba90826c7bae400ce764a88c94fda06b756c599250e8d2e9d7/ansible_core-2.21.7.tar.gz) · SHA-256 `59befcde2782d45f69a47bee3d4451aa4d919be3fc83e97a4c4a334db62c6337`.
