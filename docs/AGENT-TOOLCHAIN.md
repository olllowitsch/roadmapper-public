# Versionierte Toolchain für den externen Agent

Das externe Playbook `ansible/agent.yml` akzeptiert
`agent_toolchain_lock` als absoluten Pfad zu einem root-eigenen JSON-Lock.
Der Lock gilt für Ubuntu 24.04 oder 26.04 auf amd64. Kompatible Werkzeuge
werden über den Dienst-PATH wiederverwendet.

Der Lock enthält `format: 1`, die Zielversion unter `ubuntu` und die
exakten Versionen von `node`, `npm` und `codex` unter `tools`. Bei
fehlenden Werkzeugen enthält `artifacts` die passenden Einträge `node`
und `codex` mit jeweils `path`, `sha256` und `source`. Diese Felder
geben den absoluten lokalen Archivpfad, dessen SHA-256 und die öffentliche
HTTPS-Herkunft an. Die Archive enthalten reguläre Dateien und Verzeichnisse
ohne zusätzliches Oberverzeichnis. Das Node-Archiv enthält `bin/node` und
den npm-Baum unter `lib/node_modules/npm`. Das Codex-Archiv enthält den
Inhalt von `vendor/x86_64-unknown-linux-musl` aus dem geprüften
Plattformpaket einschließlich `codex-resources/bwrap`.

Für Browsertests `browser` mit den Feldern `playwright`, `chromium`,
`playwright_source` und `chromium_source` auswählen. Die Versionswerte
sind die exakte Playwright-Version und die vollständige Ausgabe von
`chromium --version`. Bei Bedarf beschreibt `artifacts.browser` das
Archiv mit `chromium`, seinen Ressourcen und `playwright-core`.
Eine gezielte AppArmor-Reparatur kann zusätzlich das geprüfte
Ubuntu-Profil `bwrap-userns-restrict` nutzen. Dazu unter `apparmor` den
lokalen `path`, die `sha256`-Prüfsumme und die passende installierte
`package_version` angeben.

Die Reparatur unterstützt die vollständige Ubuntu-Regelfolge mit ABI 4.0
und `attach_disconnected` auf Ubuntu 24.04 sowie mit ABI 5.0 und
`attach_disconnected,mediate_deleted` auf Ubuntu 26.04. Die jeweiligen
Elternübergänge `px` und `pix` sowie die Capability-Sperre im Kindprofil
bleiben erhalten. Das abgeleitete Profil gilt ausschließlich für das
mitgelieferte Bubblewrap. Abweichende Regeln blockieren die Reparatur.

Mit `--check` Auswahl und Pfade prüfen. Änderungen setzen ein bestätigtes
Wartungsfenster voraus. Bei einem bereits aktiven Agenten die Arbeit
abschließen und den Dienst vor einer Toolchain-Änderung kontrolliert
anhalten. `--tags toolchain` führt nur die Hostvorbereitung aus und benötigt
`agent_archive`, `agent_version` und `agent_sha256` aus dem gleichen
Playbook-Stand.

Beim Launcher in der separaten Agent-JSON-Datei für die Wartung einer
installierten externen 4.0.0 `agent_action` auf `toolchain` setzen.
Zusätzlich nur `agent_id`, den absoluten Pfad `agent_toolchain_lock` und
`agent_maintenance_confirmed` mit Wert `true` übergeben. Im bestätigten
Wartungsfenster die neue Auswahl mit `rm_release agent --agent /root/agent.json`
prüfen. Für eine Änderung den Agenten nach Abschluss aller Aufträge
kontrolliert stoppen und den Aufruf mit `--apply` ausführen. Archiv,
Version, UUID und installiertes Agent-Binary müssen übereinstimmen.
Anschließend den neuen bestätigten Pull derselben UUID prüfen.

Die Sandbox-Probe läuft ohne Modellturn. Die Codex-Anmeldung im
Dienstkonto erfolgt persönlich.

Der root-eigene Laufzeitvertrag liegt unter
`/usr/local/lib/roadmapper-toolchain/runtime-v1.json`. Restricted REVIEW
verwendet das literale, überprüfte Bubblewrap und bindet nur Node und
den npm-Paketbaum read-only ein. Der Installer prüft den separaten Runner
modellfrei mit dem geprüften Agent-Zielbinary unter systemd. Die Vorprüfung
`restricted-review-preflight` prüft gepinnte Node/npm-Versionen, den Node-Test
und die Namespace-, Rechte- und Pfadbedingungen. Bei installierter Unit
bestätigt `toolchain-service-conditions` die Bindung an die effektive
Dienstidentität, die Sandbox-Einstellungen und die Workspace-Freigaben.
Für einen synthetischen
Node-Test ohne Pakete `review-test candidate` im autorisierten Testprojekt
verwenden. Offline-Pakettests mit `--requires=npm` setzen den bestehenden
Offline-npm-Cache voraus.

## Lokaler Agent eines installierten V4.0.0-Controllers

Der normale Controller-Installer bleibt für Shell-Aufträge vollständig
nutzbar. Die Modell-Toolchain lässt sich nach der Installation aus dem
geprüften Controller-Paket vorbereiten. Verwenden Sie für die vom Installer
angelegte `roadmapper-agent.service` den Modus `standard`. Für eine
Installation mit `local_agent: isolated` und
`roadmapper-local-agent.service` verwenden Sie `isolated`. Beide lesen die
Controller-Konfiguration aus `/etc/roadmapper/agent.json`. Externe Agenten
mit `/etc/roadmapper-agent/agent.json` verwenden weiterhin das externe
Playbook. Node, npm, Codex und der Laufzeitvertrag sind hostweit. Im
isolierten Modus muss der externe Agent vor Änderungen an dieser Auswahl
separat kontrolliert angehalten sein.

Das bei der Neuinstallation verwendete Archiv mit dem geprüften Launcher
über `rm_release bootstrap` erneut prüfen und entpacken. Den Hash für
`--installed-payload-sha256` aus der Zeile für `./payload.tar.gz` in
`SHA256SUMS` dieses Archivs übernehmen. Die Routine gleicht den Hash mit
der Installationsreservierung und das Agent-Binary mit dem Payload ab.

Auftragsquellen für das Wartungsfenster aussetzen, offene Arbeit regulär
abschließen und den lokalen Dienst aktiv lassen. Root-lokal ausführen
und die drei Beispielwerte durch die geprüften Pfade und den Hash
ersetzen.

```bash
bundle=/root/verified/roadmapper-install-4.0.0-linux-amd64
installed_payload="$bundle/payload.tar.gz"
installed_sha=SHA256_FUER_PAYLOAD_TAR_GZ
lock=/root/verified/toolchain/toolchain.json

sudo /usr/bin/python3 -I -B "$bundle/ansible/local-agent-toolchain.py" \
  --mode standard --lock "$lock" --installed-payload "$installed_payload" \
  --installed-payload-sha256 "$installed_sha" --maintenance-confirmed --check
```

Denselben Aufruf ohne `--check` ausführen und für die Wiederholungsprobe
einmal identisch wiederholen. Check meldet den Plan. Apply setzt
`31-local-toolchain.conf` ausschließlich an der geprüften lokalen Unit.
`AF_NETLINK` erlaubt Bubblewrap, das Loopback-Interface im privaten
Netzwerk-Namespace einzurichten. Workspace-Freigaben, Prozessrechte und
die globalen AppArmor-/Userns-Werte werden geprüft. Die modellfreie
CODE-Probe verwendet einen temporären Unterordner im lokalen Workspace
für Schreib- und Nur-Lese-Tests. Der Restricted-REVIEW-Runner prüft
separat die privaten Namespaces, Canaries und read-only Node/npm-Mounts.
Der Wiederanlauf muss einen neuen authentifizierten Pull derselben
UUID liefern. Die Wiederholung meldet `unchanged` und bestätigt einen
weiteren Pull in derselben Invocation.

Die persönliche Anmeldung erfolgt erst danach. Das effektive Codex-Home
ist unter der Standard-Unit `/var/lib/roadmapper-agent/spool/codex`. In
der isolierten Variante entsprechend `roadmapper-local-agent` als
Konto und Pfadkomponente einsetzen.

```bash
sudo -u roadmapper-agent -- /usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin \
  HOME=/var/lib/roadmapper-agent/spool/codex \
  CODEX_HOME=/var/lib/roadmapper-agent/spool/codex TERM=xterm \
  /bin/sh -ec 'umask 077
    test -d "$CODEX_HOME" || mkdir -m 0700 -- "$CODEX_HOME"
    cd "$CODEX_HOME"
    exec codex login --device-auth'
```

Erst nach Anmeldung im autorisierten Testprojekt je einen kleinen CODE-
und Restricted-REVIEW-Auftrag ausführen. Die Toolchain-Vorprüfung benötigt
keinen Anbieter-Login und startet keinen Modellturn.

Bei fehlgeschlagener Vorprüfung oder fehlendem Pull nach dem Start nimmt
Apply seine Aktivierungen zurück und startet den bisherigen Dienst wieder.
Ein bestätigter Pull der wiederhergestellten Unit erscheint separat.
Bereits entpackte, hashgebundene Node-/Codex-Versionen können als inaktive
Artefakte im Store verbleiben. Bei `Recovery incomplete` oder nach einem
harten Abbruch Auftragsquellen weiter ausgesetzt lassen und den aktuellen
Unit-Status, `journalctl -u roadmapper-agent.service`, eventuelle
`roadmapper-toolchain-probe-*.service`-Units und die Sperre
`/run/lock/roadmapper-agent-install` prüfen. Im isolierten Modus den
entsprechenden Dienst prüfen. Vor einem erneuten Apply den gesicherten
Wartungsstand oder die zuvor dokumentierten Runtime-Verweise, den
Runtime-Vertrag, das verwaltete AppArmor-Profil und das eigene Drop-in
wiederherstellen und `systemctl daemon-reload` ausführen. Die Sperre nur
nach bestätigtem Ende aller beteiligten Prozesse freigeben. Die
ursprüngliche Unit starten, den Pull im Controller verifizieren und den
gleichen Check/Apply mit dem gepinnten Lock wiederholen.
