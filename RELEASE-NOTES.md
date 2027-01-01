# Roadmapper – Human-directed, AI-powered software development.

## Brosoft Roadmapper 4.0.0 Recore

**Release-Kandidat für `olllowitsch/roadmapper-public`, Tag `v4.0.0`, Schema 076.** Die Veröffentlichung und die persönliche Freigabe stehen aus. Die [Installationsanleitung](README.md) gilt für den freigegebenen Stand.

### Entwicklung mit Recore

- Ein Milestone bündelt die ausgewählten Checkpoint-Revisionen in einem eingefrorenen Plan. CODE arbeitet in einem gemeinsamen Git-Worktree. Jeder Job erhält eine eigene Sitzung. Über **Jobs** lassen sich Ausgaben und Ergebnisse verfolgen, über **Development** der geprüfte Stand und seine Historie.
- VALIDATE prüft den ganzen Kandidaten und liefert für neue Pläne einen strukturierten Bericht je Checkpoint mit Zusammenfassung, Belegen, Befunden und Vorschlägen. **Correct** beauftragt eine gemeinsame Korrektur mit erneuter Gesamtprüfung. **Add to backlog** übernimmt nur den ausgewählten Vorschlag. **Validation history** hält frühere Versuche mit ihren zugehörigen Kandidaten und Belegen fest.
- **General Settings → MCP** bietet Confirm, Permit und Deny für Operatoraktionen an. Änderungen am Modus sind dem angemeldeten Betreiber vorbehalten. Die persönliche Abnahme gilt gemeinsam für alle Checkpoints des geprüften Milestones. Auch ausschließlich bestandene Prüfungen bewirken keine Freigabe.
- Webdienst, Browserdateien, lokaler und externer Agent sowie Installations- und Recovery-Werkzeuge gehören zum selben Release. Neue Milestone-Aufträge benötigen die Fähigkeit `accept_milestone_run`. Für die Ausführungsprüfung vor der Reservierung benötigen CODE und REVIEW `accept_test_probe`.

### Neuinstallation und Wiederherstellung

Das Release ist **ausschließlich für eine Neuinstallation** auf einem freien Ziel vorgesehen. Das Setup weist bestehende Installationen zurück, auch bei derselben Version. Es initialisiert eine leere Datenbank mit den SQL-Dateien 001–076. Für die [Installationsprofile](docs/ANSIBLE-M50.20.md) gelten eigene Voraussetzungen für PostgreSQL und HTTPS. Der Launcher benötigt Ubuntu 26.04 LTS auf amd64 mit System-Python 3.14. Die [Modell-Toolchain](docs/AGENT-TOOLCHAIN.md), persönliche Anmeldung und die [optionale Testinfrastruktur](docs/TESTUMGEBUNG.md) sind separat einzurichten.

Die [Wiederherstellung](docs/ANSIBLE-M50.50.md) setzt eine vollständige Sicherung von 4.0.0 mit Schema 076 voraus. Die Sicherung auf einem getrennten freien Ziel prüfen. Restore und Aktivierung erfordern eigene Bestätigungen. Vor Aktivierung die Quellinstanz unabhängig sperren und die Agent-Identität abgleichen. Externe Arbeitsbereiche, Agenten und externe PKI separat sichern. Das native Projektpaketformat unterstützt Schema 076 nicht.

### Offene Prüfungen und Freigabe

Vor der Veröffentlichung sind der reproduzierbare Vollbau mit den festgelegten Originalabhängigkeiten, Paket-, Lizenz- und Herkunftsnachweise sowie die unabhängige Prüfung und persönliche Entscheidung des Betreibers offen. Auf den Zielsystemen sind die Neuinstallation mit realem Ansible, APT, systemd und Nginx, die Sicherung und Wiederherstellung einschließlich Aktivierung sowie externe Agenten, Broker und Anbieteranmeldung praktisch zu prüfen. URLs und Dateinamen bezeichnen das geplante Release. Erst nach der Veröffentlichung lassen sich die tatsächlichen Downloads gegen die freigegebenen Prüfsummen prüfen.
