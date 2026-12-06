# Datenschutz und TOMs (DSGVO / GOBD) — TellerKlar

Dieser Text beschreibt, wie TellerKlar personenbezogene Daten verarbeitet,
welche technischen und organisatorischen Maßnahmen (TOMs, Art. 32 DSGVO) im
Produkt umgesetzt sind, und wo die Grenze zwischen Produkt und Betrieb liegt.
Er richtet sich an den **Betreiber einer Instanz** (Restaurant/Gruppe), der die
verantwortliche Stelle im Sinne der DSGVO ist.

**Stand:** Dezember 2026 · **Codebasis:** `feature/de-market` ab Commit `7c2ef7b`

---

## 1. Rollenverteilung

| Rolle | Wer | Pflichten |
|---|---|---|
| **Verantwortlicher** (Art. 4 Nr. 7) | Der Betreiber der TellerKlar-Instanz (Gastwirt). Er entscheidet über Zwecke und Mittel der Verarbeitung von Gast-, Kunden- und Mitarbeiterdaten. | Informationspflichten (Art. 13/14), Löschkonzept, Betroffenenrechte, ggf. Verzeichnis von Verarbeitungstätigkeiten |
| **Auftragsverarbeiter** (Art. 28) | 1. Der Hoster des Servers (bei Selbst-Hosting: der Betreiber selbst). 2. **fiskaltrust** als Middleware-Betreiber: die TSE-Queue verarbeitet Belegdaten zwingend (KassenSichV). 3. Optionaler SMTP-Anbieter für E-Mails (z. B. SendLayer). | AV-Verträge; fiskaltrust und SMTP-Anbieter bieten sie eigenständig an |
| **Hersteller** | Diese Software (TellerKlar-Fork). Liefert die TOMs des Produkts (dieses Dokument, Abschnitt 4) und datensparsame Voreinstellungen. | keine Verarbeitung — wir haben keinen Zugriff auf Instanzdaten |

**Wichtig für KassenSichV-Fachkreise:** Fiscalisierungsdaten (`FtReceipt`, MARK,
QR-Code) sind nicht frei löschbar — § 146a AO verlangt 10 Jahre Aufbewahrung
(BAO-Standard, § 147 AO). Die DSGVO-Ausnahme steht in Art. 17 Abs. 3 lit. b
("aufbewahrungspflichtig"). Die Löschkonzepte unten respektieren das.

## 2. Welche personenbezogenen Daten verarbeitet das System

Aus dem Prisma-Schema (`apps/backend/prisma/schema.prisma`), Stand Dezember 2026:

| Datenkategorie | Modelle / Felder | Zweck | Rechtsgrundlage (typisch) |
|---|---|---|---|
| **Mitarbeiter** | `User`: name, email, phone, PIN-Hash, Rollen | Login, Lohn/Anwesenheit (`Attendance`, `PayRun`), RBAC | Art. 6(1)(b) Arbeitsvertrag; § 26 BDSG Beschäftigtenkontext |
| **Stammkunden** | `Customer`: name, phone, email, address, birthday/anniversary, allergies, notes, loyalty points, USt-IdNr. (B2B-Felder) | Stammkundenpflege, Treuepunkte, Rechnungen | Art. 6(1)(a) Einwilligung für Marketing / (f) berechtigtes Interesse für Vertragskonto |
| **Lieferadressen** | `CustomerAddress`; wird beim Auftrag in `Order.deliveryAddress` **kopiert** (spätere Löschung schreibt alte Belege nicht um) | Lieferung | Art. 6(1)(b) |
| **Gast-Sessions** | `TableSessionGrant`: nur **Hash** eines Trägers, an Session gebunden; kein Klartexttoken in der DB | QR/Tisch-Bestellung ohne Login | Art. 6(1)(f), datensparsam nach § 165 TDDDG |
| **Belege (Fiskal)** | `FtReceipt`: Belegdaten, MARK, QR-Code, Hash; `MyDataReceipt` (GR-Modul, in DE ungenutzt) | Pflicht nach § 146a AO / KassenSichV | legal duty Art. 6(1)(c) + Art. 17(3)(b) |
| **Rechnungen (B2B)** | `OutgoingInvoice` mit **Snapshot** der Käuferdaten (`billingName`, `billingVatId`, …), XRechnung | EN 16931 e-Rechnung, § 14 UStG | legal duty |
| **Audit-Log** | `AuditLog`: userId, Aktion, Entität, Metadaten, Zeitstempel; `userId` geht bei Account-Löschung auf `NULL` (SetNull) | Nachvollziehbarkeit, GOBD | Art. 6(1)(c)/(f) |
| **Betriebskommunikation** | `Notification`, E-Mail-Versand über konfigurierten SMTP | betriebliche Hinweise | Art. 6(1)(f) |

**Nicht enthalten:** Tracking-/Analysepixel, Werbenetzwerk-Cookies,
Fingerprints. Externe Netzausgänge der App sind fiskaltrust (Beleg),
SMTP (Mail, wenn konfiguriert) und der Update-Check (anonyme
GHCR-Manifest-Abfrage ohne personenbezogene Daten — `update.service.ts`).

## 3. Löschkonzept

### 3.1 Was die Software von sich aus löscht

| Daten | Verhalten | Ort |
|---|---|---|
| Bestellbezogene Session-Grants | laufen mit der Session ab (`expires`, nur Hash gespeichert) | `TableSessionGrant` |
| Kontodaten bei Kündigung | Delete-Cascade über Branch-Kette (`CustomerAddress`, `PointsLedger`, …) und `SetNull` für Audit-Log-Referenzen | Schema-Relationen |
| Fehlgeschlagene Übermittlung | `retryCount` mit Backoff; FAILED-Zeilen bleiben für Betriebsprüfung erhalten, keine automatische Löschung | `FtReceipt` |
| E-Mail-Versuche | Statuszeile, bei Löschen des Empfängers mitkaskadiert | Mail-Modul |

### 3.2 Was der Betreiber einrichten muss (Pflichtenposition)

- **Aufbewahrungsgrenzen in der Praxis:** Das System bewahrt Geschäftsdaten
  dauerhaft auf (Buchführungspflicht 10 Jahre, § 147 AO; Belege analog).
  Ein **Betriebs-**Löschkonzept z. B. "Gastkonten ohne Bewegung > 36 Monate
  löschen, außer laufende Abo-Beziehungen" ist als **regelmäßiger Export +
  Lösch-Lauf gegen die API** oder als SQL-Wartungsfenster umzusetzen —
  die REST-/Service-Schicht bietet die Endpunkte (`DELETE` eines Customers
  kaskadiert sauber). Ein in-App-Automatikjob dafür ist **nicht** in der
  aktuellen Version enthalten.
- **Backups:** Das Backup-Modul (`src/backup/backup-schedule.ts`) plant und
  erzeugt Backups lokal; **es rotiert selbst nicht automatisch** — die
  Betreiberin zieht Kopien weg und bestimmt ihre Aufbewahrung. Backups von
  personenbezogenen Daten sind im Löschkonzept auszuweisen (Vorschlag:
  Backup-Zyklus ≤ 35 Tage, danach überschalt).
- **Server-/Access-Logs** liegen bei Hoster/Reverse-Proxy (nicht im Produkt);
  Aufbewahrung im Hostingvertrag festzurren (üblich: 7–30 Tage).

### 3.3 Fiskal- und Rechnungsdaten — bewusste Ausnahme

`FtReceipt`/`OutgoingInvoice`/Buchhaltung sind **nicht löschbar**, bis die
gesetzliche Frist (10 Jahre, Ende der Aufbewahrungsfrist = Ende des Kalenderjahres
+ 10) abgelaufen ist. Nach Ablauf: normal löschen — die Zeilen tragen
`cbReceiptMoment`/`createdAt` als Bemessungsgrundlage. Kassenabsturz-Argumente
("Nichts löschen") gelten nur für die TSE-Logfile-Daten in der Middleware des
fiskaltrust (dort separat zu entsorgen, sobald die Kasse ausser Betrieb ist:
Aussonderung nach § 146a Abs. 4 AO).

## 4. TOMs im Produkt (Art. 32 DSGVO) — implementiert

| Maßnahme | Umsetzung | Verifikation im Code |
|---|---|---|
| **Pseudonymisierung von Session-Trägern** | Gast-Bearer-Tokens nur als SHA-Hash in DB, kein Klartext | `TableSessionGrant` (Schema-Kommentar) |
| **Passwort-/PIN-Hashing** | PIN-/Passwort-Hash, keine Klartext-Speicherung; Sessions serverseitig invalidierbar | `User.passwordHash` etc., Auth-Modul |
| **Rollen-/Zweigstellen-Trennung** | RBAC mit feingranularen Permissions, `UserBranch`-Scope, `BranchAccessService` als DI-Wächter in MyData/Invoices-Modulen | `RBAC`-Module, CI-Tests |
| **Auditierbarkeit** | Alle sachlichen Aktionen in `AuditLog`; Nutzer-ID-Referenz wird bei Kontoende entpersonifiziert (SetNull), die Historie bleibt prüfbar ohne Personenbezug | Schema-Kommentar |
| **Transportverschlüsselung** | Cookie-Flag `COOKIE_SECURE` (**opt-in, default `false`** — für den Betrieb über TLS/öffentliches Internet im Deploy-Environment auf `true` setzen), CSP-Konzept (`docs/WEB-CSP.md`), TLS beim Reverse-Proxy/Hoster zu konfigurieren | `auth.controller.ts` (Kommentar "Default to false; opt in explicitly"), CSP-Doku |
| **Datensparsame Voreinstellung beim Checkout** | Gast kann Tisch ohne Konto/Bestellhistorie nutzen; Rechnungsdaten werden nur erfragt, wenn eine B2B-Rechnung ausgestellt wird | Order-Flow, Invoice-Snapshot-Logik |
| **Markt-Trennung der Fiskal-Module** | DE-Instanz läuft mit `fiskaltrust-de` (KassenSichV); die GR-(`mydata`) und ES-(`verifactu`)Pfade sind im Code vorhanden, aber nur aktiv, wenn die jeweilige Markt-/Landes-Konfiguration es vorsieht — keine übergreifende Absicherung von Daten in fremde Rechtsräume | `orders.service.ts` Dispatch nach `country` |
| **Snapshot-Prinzip für Rechnungen** | Käuferdaten werden in den Beleg **kopiert**; spätere Änderung oder Löschung eines Kundenkontos verfälscht keine ausgestellten Rechnung *(Recht auf Berichtigung wird über Rechnungs­korrektur, nicht über Neuschreiben alter Dokumente erfüllt — GOBD)* | `OutgoingInvoice`-Kommentar |
| **Externe Netzausgänge begrenzt** | fiskaltrust (Belegdaten, Pflicht), SMTP (E-Mail), Update-Check (anonym). Kein Telemetrie-, kein Analysekanal | `update.service.ts`, Mail-Modul |
| **Backups** | Zeitgesteuertes Backup-Modul mit Schedule-Logik und Speicherort-Config; **Verschlüsselung des Backup-Ablageorts** (rest-at-rest) ist dem Betrieb zugeordnet — bei k3s-Guide: restic-Repo mit Verschlüsselung | `backup-schedule.ts`, k3s-Backup-Skill |
| **Update- und Patch-Richtlinie** | Dependabot-Workflow, CI-Workflow-Set mit `commit-check`; Updater zieht nur Images aus **diesem** Fork-Registry (`update.service.ts` auf `chrisadm-de/tellerklar-*`), kein Upstream-Überschreiben | Workflow-Dateien |

## 5. TOMs im Betrieb (Art. 32) — vom Betreiber zu dokumentieren

Diese Punkte **kann die Software nicht substituieren**; sie gehören in die
Betriebs-TOMs der Instanz (Template-Abschnitt, zum Ausfüllen):

1. **Zugangskontrolle**: Wer hat SSH/Admin-Zugang zum Server? (Namen, Zweckbindung)
2. **Eintrittskontrolle**: wo steht der Server (Eigenbetrieb, Colocation, Cloud)?
3. **Verschlüsselung at rest**: Festplatten-/Volume-Verschlüsselung, Backup-Verschlüsselung (restic/gpg).
4. **Gewährleistungs­-/Patch-Prozess**: Wer wendet Security-Updates an, wie schnell (SLA-Ziel)?
5. **Netzwerksicherheit**: Firewall/VPN, kein exponiertes DB-Listening, Fail2ban (Guide: `k3s-vserver-fail2ban`).
6. **Protocollog-Verkürzung** beim Hoster: IP-Logs ohne Gerichtsfunktion, Befristung.
7. **Verzeichnis von Verarbeitungstätigkeiten** (Art. 30): Muster in Abschnitt 2 tabellarisch übernommen.
8. **Betroffenenrechte-Prozess**: wer antwortet auf Auskunft/Löschung in welchem Zeitraum (Antwortfrist Art. 12(3): 1 Monat); Auskunft endpunktlos → per Export + SQL-Abfrage.
9. **Verfahren bei Kassenstilllegung** (§ 146a Abs. 4 AO): TSE-Aussonderung, Middleware deaktivieren, Queue-Export sichern.
10. **Notfallkonzept**: Backup-Restore-Übung dokumentiert (Datum, Resultat).

## 6. DSFinV-K-Export konkret (Datenschutz-Sicht)

Der DSFinV-K-Export (noch offen im Produkt, siehe CHANGELOG "Not yet done")
enthält **personenbezogene Daten nur in dem Maße, wie sie im
Kassenbeleg stehen** (Kundennummer/Lieferadresse, soweit erfasst) und **TSE-Signaturdaten
ohne Personenbezug**. Datenschutzrelevante Konsequenzen für die künftige
Implementierung — als Vorsatz festgehalten:

1. Export **per Endpunkt mit RBAC** (`instance-operator`-Level), nicht öffentlich.
2. Export **streamed** (kein Server-Disk-Cache), Rate-Limit und Audit-Eintrag beim Abruf.
3. Löschfrist für generierte Export-Artefakte: standardmäßig **kein Persistieren**;
   sollte später ein Datei-Cache nötig sein, dann mit TTL ≤ 24 h und Verschlüsselung.
4. Der Export ist **GOBD-konform zu protokollieren** (wer, wann, welche Periode) —
   über `AuditLog` abgedeckt.

## 7. Checkliste für den Betreiber (kopierfertig)

```text
[ ] Verantwortlicher benannt (Kontakt im Impressum/Datenschutzerklärung)
[ ] Verzeichnis der Verarbeitungstätigkeiten geführt (Abschnitt 2 als Quelle)
[ ] AVV mit fiskaltrust abgeschlossen (fiskaltrust stellt AV-Vertrag bereit)
[ ] AVV mit SMTP-Anbieter (falls genutzt), DPA
[ ] Hostingvertrag: IP-Log-Befristung, Subunternehmerliste, Löschhilfe
[ ] Firewall/Fail2ban aktiv, DB nicht öffentlich erreichbar
[ ] Backup-Zyklus + Verschlüsselung + Restore-Übung dokumentiert
[ ] Löschregeln für Gastkonten festgelegt (Frist, Ausnahmen, Weg: API/SQL)
[ ] Aufbewahrungsfrist Fiskal/Rechnungen: 10 Jahre kalenderjährlich markiert
[ ] Betroffenenrechte: Kontakt, Fristen, Form für Auskunft/Löschung
[ ] Datenschutzerklärung: Zweck je Datenart (Abschnitt 2), Drittlandempfänger (keine, außer fiskaltrust-SitZ DE/EU prüfen)
[ ] Kassenstilllegungs-Verfahren notiert (TSE-Aussonderung)
```

---

*Quellen für sämtliche Aussagen: Prisma-Schema, Modul-Quelltext und Migrationen
des Repos (Commit `7c2ef7b`); fiskaltrust-Dokumentation (Referenztabellen DE);
AO/GOBD/DSGVO-Konsultation in der deutschen Fassung. Rechtsberatung ersetzt
dieses Dokument nicht.*

*Hinweis zur Aktualisierung: Die Abschnitte 2–4 sind an das Prisma-Schema und
die Modulstruktur gekoppelt. Neue datenverarbeitende Module → Tabelle in
Abschnitt 2 ergänzen. Stand: 2026-12-06.*
