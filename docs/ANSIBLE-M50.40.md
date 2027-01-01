# Externen Roadmapper-Agent installieren

Für Roadmapper 4.0.0 auf einem eigenen freien Agent-Ziel eine neue Registrierung über **Agents → New agent** anlegen. Eine UUID darf immer nur eine aktive Instanz haben. Die Registrierung und den Token privat halten. Für den Controller genügt zunächst der mitgelieferte lokale Agent.

Der geprüfte Launcher gemäß README benötigt Ubuntu 26.04 LTS auf amd64 mit systemd, System-Python 3.14 und python3-venv. Git für Git-Workspaces separat bereitstellen. Auf dem Ziel die HTTPS-Origin, DNS, Uhrzeit und gegebenenfalls den privaten CA-Vertrauensanker prüfen. Das äußere Agent-Ansible-Archiv enthält das Playbook `ansible/agent.yml`, die Wheels und das innere Archiv mit dem Go-Agenten.

1. Das exklusive Wartungsfenster bestätigen und offene Arbeit abschließen. Unter `/root/registration.private` mit Modus 0600 je eine Zeile für HTTPS-Origin, UUID und Token hinterlegen. Die separate Datei `/root/agent.json` enthält die Auswahl aus der Release-Anleitung mit `agent_action: install`. Geheimnisse gehören ausschließlich in die private Registrierungsdatei.
2. In der gemäß README vorbereiteten Root-Shell `rm_release agent --agent /root/agent.json` ausführen. Nach erfolgreicher Prüfung und eigener Freigabe mit zusätzlichem `--apply` installieren. Die Konfiguration, den laufenden Dienst `roadmapper-agent.service`, PID, Version 4.0.0 und einen neuen bestätigten Pull derselben UUID prüfen.
3. Nur eine unterbrochene Ersteinrichtung mit passender Reservierung lässt sich über `agent_action: resume` fortsetzen. Dieselbe UUID, Archivprüfsumme, Version und bestätigte Wartung verwenden. Keine neuen Zugangsdaten, Workspaces oder CA-Pfade übergeben. Bei unklarer Zuordnung abbrechen und die vorhandenen Dateien zur Prüfung erhalten.

Für Codex-Jobs die [Agent-Toolchain](AGENT-TOOLCHAIN.md) und die Sandbox prüfen. Die persönliche Anmeldung im wirksamen Codex-Home des Dienstkontos erfolgt separat. Erst danach in einem dafür vorgesehenen Testprojekt CODE und REVIEW prüfen.
