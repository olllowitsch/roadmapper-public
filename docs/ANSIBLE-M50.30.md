# Lokales Update

Für v3.0.0 gilt die Schema-061-Matrix der Release-Anleitung. Der einzige
Controller-Übergang ist vom verwalteten internen V3-Payload auf Schema 061.
Das exakte Zielpayload kann erneut geprüft werden. V2 und Schema 020/027 sind ausgeschlossen.

**Jede zusätzliche Agent-Registrierung sperrt das Controller-Update, auch deaktiviert. Keine Datensätze löschen oder Sperren umgehen.**

Nur für vom Installer reservierte Installationen mit dedicated/nginx_private
oder shared/nginx_existing. Vorab ein geprüftes Backup und ein Wartungsfenster
vorsehen. Laufende Arbeiten abschließen und weitere Schreibzugriffe sperren.

Den SHA-256 des Archivs unabhängig bestätigen. In ein neues, geschütztes
Verzeichnis entpacken und im Paketverzeichnis `sha256sum --strict -c SHA256SUMS`
ausführen. Den Quellhash des **installierten** Payloads aus dem vertrauenswürdigen
Installationsnachweis mit /etc/roadmapper/install.json und dem Ziel von
/opt/roadmapper/current abgleichen. In einer Root-Shell mit der vorgesehenen
Ansible-Umgebung den Preflight ausführen.

```bash
bash ansible/update-local.sh "$venv" "$source_sha"
```

Origin, Schema, Agent und Ziel-Build mit dem geplanten Update vergleichen.
Nur nach Freigabe und erfolgreichem Preflight denselben Befehl mit zusätzlichem
Argument `--apply` ausführen. Anschließend Dienstzustand, HTTPS, Build-ID,
Schema und Agent-Heartbeat prüfen. Bei unklarem Ausgang keine Sperren entfernen.
