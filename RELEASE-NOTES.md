# Roadmapper – Human-directed, AI-powered software development.

## Brosoft Roadmapper 4.0.0 Recore

[Release v4.0.0 und Downloads](https://github.com/olllowitsch/roadmapper-public/releases/tag/v4.0.0) · [Installationsanleitung](README.md) · PostgreSQL-Schema 076

### Entwicklung mit Recore

- Ein Milestone bündelt die ausgewählten Checkpoint-Revisionen in einem eingefrorenen Plan. CODE arbeitet in einem gemeinsamen Git-Worktree. Jeder Job erhält eine eigene Sitzung. Über **Jobs** lassen sich Ausgaben und Ergebnisse verfolgen, über **Development** der geprüfte Stand und seine Historie.
- VALIDATE prüft den ganzen Kandidaten und liefert für neue Pläne einen strukturierten Bericht je Checkpoint mit Zusammenfassung, Belegen, Befunden und Vorschlägen. **Correct** beauftragt eine gemeinsame Korrektur mit erneuter Gesamtprüfung. **Add to backlog** übernimmt nur den ausgewählten Vorschlag. **Validation history** hält frühere Versuche mit ihren zugehörigen Kandidaten und Belegen fest.
- **General Settings → MCP** bietet Confirm, Permit und Deny für Operatoraktionen an. Änderungen am Modus sind dem angemeldeten Betreiber vorbehalten. Die persönliche Abnahme gilt gemeinsam für alle Checkpoints des geprüften Milestones. Auch ausschließlich bestandene Prüfungen bewirken keine Freigabe.
- Webdienst, Browserdateien, lokaler und externer Agent sowie Installations- und Recovery-Werkzeuge gehören zum selben Release. Neue Milestone-Aufträge benötigen die Fähigkeit `accept_milestone_run`. Für die Ausführungsprüfung vor der Reservierung benötigen CODE und REVIEW `accept_test_probe`.

### Neuinstallation und Wiederherstellung

Das Release ist **ausschließlich für eine Neuinstallation** auf einem freien Ziel vorgesehen. Das Setup weist bestehende Installationen zurück, auch bei derselben Version. Es initialisiert eine leere Datenbank mit den SQL-Dateien 001–076. Für die [Installationsprofile](docs/ANSIBLE-M50.20.md) gelten eigene Voraussetzungen für PostgreSQL und HTTPS. Der Launcher benötigt Ubuntu 26.04 LTS auf amd64 mit System-Python 3.14. Die [Modell-Toolchain](docs/AGENT-TOOLCHAIN.md), persönliche Anmeldung und die [optionale Testinfrastruktur](docs/TESTUMGEBUNG.md) sind separat einzurichten.

Die [Wiederherstellung](docs/ANSIBLE-M50.50.md) setzt eine vollständige Sicherung von 4.0.0 mit Schema 076 voraus. Die Sicherung auf einem getrennten freien Ziel prüfen. Restore und Aktivierung erfordern eigene Bestätigungen. Vor Aktivierung die Quellinstanz unabhängig sperren und die Agent-Identität abgleichen. Externe Arbeitsbereiche, Agenten und externe PKI separat sichern. Das native Projektpaketformat unterstützt Schema 076 nicht.

### Prüfstand zur Veröffentlichung

Zwei vollständige Builds mit den festgelegten Originalabhängigkeiten lieferten bytegleiche Dateien. Alle neun öffentlichen Downloads stimmen mit den geprüften Dateien überein.

Auf einer frischen Ubuntu-26.04-VM wurden die Installation mit Ansible, PostgreSQL 18, Nginx und systemd sowie HTTPS-Anmeldung, MCP, lokaler Agent, Shell-Job und Git-Vorbereitung eines Milestones geprüft. Nach Wiederherstellung der Datenbank in einem separaten Cluster stimmten alle 52 Prüfsummen für Tabellen und Sequenzen mit dem Sicherungsmanifest überein.

Auf dieser VM stehen ein vollständiger KI-Lauf mit CODE und VALIDATE sowie die Wiederherstellung und Aktivierung auf einem zweiten Host aus. Externe Agenten und der optionale Testbroker waren nicht Teil des Hosttests.
