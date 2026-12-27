# Externen Roadmapper-Agent lokal installieren und aktualisieren

> **Vor jeder zusätzlichen Registrierung und vor dem Controller-Update** prüft der Betreiber die Updateplanung. Bereits eine weitere Agent-Registrierung blockiert den Wechsel, auch wenn sie deaktiviert ist. Erst das Controller-Update abschließen. Spätere Updates bleiben mit der zusätzlichen Registrierung gesperrt. Keine Datensätze löschen oder die Wartungssperre umgehen.

Das eigenständige Playbook ansible/agent.yml installiert den externen Go-Agent auf Ubuntu 24.04 oder 26.04 mit amd64 und systemd. Der Betreiber stellt eine vorhandene, aktivierte Registrierung samt UUID und Token bereit. Auf dem Zielhost sind Python, die in ansible/requirements.txt festgelegte Ansible-Version sowie die Ubuntu-Werkzeuge für systemd, Benutzerverwaltung und Paketversionsvergleich erforderlich. Für Codex-Jobs muss die reguläre Codex-CLI auf dem Dienst-PATH liegen. Die Anmeldung erfolgt gesondert im wirksamen Codex-Home des Dienstkontos.

Für GitHub Releases den geprüften Launcher gemäß README verwenden. Das äußere
Agent-Ansible-Archiv enthält die Wheels und das innere external-agent-Archiv.
Vor Install oder Update Wartungsfenster bestätigen und alle Jobs abschließen.
Die Registrierung privat halten. Bei Unterbrechung dieselbe Auswahl mit resume
fortsetzen. Anschließend Version, PID, UUID und bestätigten Pull prüfen.

Für die versionierte Hostvorbereitung den optionalen Toolchain-Lock verwenden.
[Agent-Toolchain](AGENT-TOOLCHAIN.md)
