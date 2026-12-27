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
