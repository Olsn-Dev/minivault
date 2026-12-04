<p align="center">
  <img src="assets/banner.png" alt="MiniVault – versionshantering och utcheckning för SolidWorks med GitHub som lagring" width="100%">
</p>

<p align="center">
  <a href="https://github.com/Olsn-Dev/minivault/actions/workflows/ci.yml"><img src="https://github.com/Olsn-Dev/minivault/actions/workflows/ci.yml/badge.svg" alt="Tester"></a>
  <a href="https://github.com/Olsn-Dev/minivault/releases/latest"><img src="https://img.shields.io/github/v/release/Olsn-Dev/minivault?include_prereleases&label=senaste%20version&color=1B4372" alt="Senaste version"></a>
  <img src="https://img.shields.io/badge/plattform-Windows%20%7C%20macOS-4F95DB" alt="Plattform: Windows och macOS">
  <a href="LICENSE"><img src="https://img.shields.io/badge/licens-MIT-9CC7F0" alt="Licens: MIT"></a>
</p>

<p align="center">
  <b>Checka ut, checka in och släpp revisioner av SolidWorks-filer i ett lag.</b><br>
  Filerna ligger i ett privat GitHub-repo. Det finns ingen server att sätta upp, och inget att installera utöver appen.
</p>

<p align="center"><sub>🇬🇧 <i>MiniVault is a free, serverless alternative to PDM vaults for small SolidWorks teams. It uses a private GitHub repository with Git LFS file locking. The interface is in Swedish.</i></sub></p>

---

> [!NOTE]
> **MiniVault är under utveckling.** Kärnan är klar och testas automatiskt på Windows och macOS: utcheckning, incheckning, lås, historik, revisioner och hämtning av valda mappar. Det grafiska gränssnittet byggs nu. Se [färdplanen](#färdplan).

## Innehåll

- [Varför MiniVault?](#varför-minivault)
- [Funktioner](#funktioner)
- [Så fungerar det](#så-fungerar-det)
- [Kom igång](#kom-igång)
- [Dina filer är säkra](#dina-filer-är-säkra)
- [Vanliga frågor](#vanliga-frågor)
- [Kända begränsningar](#kända-begränsningar)
- [Färdplan](#färdplan)
- [Utveckling](#utveckling)

## Varför MiniVault?

Ett litet lag, till exempel ett studentlag, ett projekt eller en liten konstruktionsbyrå, behöver samma sak som en stor organisation: **två personer får inte ändra i samma fil samtidigt**, och man måste kunna gå tillbaka till en äldre version. Riktiga PDM-system kräver ofta en egen server, licenser och någon som sköter dem.

MiniVault gör det enklaste möjliga:

- 🔒 **Utcheckning med lås.** Bara en person åt gången kan ändra en fil. Alla andra ser vem som har den.
- 🕓 **Full historik.** Varje incheckning sparas med kommentar, och du kan hämta vilken äldre version som helst.
- 🏷️ **Revisioner A, B, C …** Märk den version som gick till tillverkning.
- ☁️ **GitHub som lagring.** Privat repo, inloggning med GitHub-kontot, ingen egen server.
- 📦 **Allt ingår.** Git och Git LFS följer med appen. Du behöver aldrig öppna terminalen.
- 💸 **Gratis.** Öppen källkod, och bara gratisverktyg används.

## Funktioner

| Funktion | Status |
|---|---|
| Checka ut / checka in (kommentar krävs) / ångra utcheckning | ✅ Kärna klar |
| Visa status per fil: ledig, utcheckad av mig, utcheckad av annan (med namn) | ✅ Kärna klar |
| Filer som inte är utcheckade är skrivskyddade | ✅ Kärna klar |
| Hämta senaste, utan att skriva över lokala ändringar utan att fråga | ✅ Kärna klar |
| Historik per fil och hämta en äldre version som kopia | ✅ Kärna klar |
| Släpp revision (A, B, C …) per fil, som Git-taggar | ✅ Kärna klar |
| Tvinga upplåsning (med varning) | ✅ Kärna klar |
| Hämta bara valda mappar (sparar bandbredd) | ✅ Kärna klar |
| Tål nätverksfel: låset släpps först när uppladdningen lyckats | ✅ Kärna klar |
| Inloggning med GitHub (device flow), token i systemets nyckelhanterare | 🚧 Pågår |
| Välj eller skapa privat repo och lokal mapp | 🚧 Pågår |
| Grafiskt gränssnitt på svenska, låsstatus uppdateras var 30:e sekund | 🚧 Pågår |
| Öppna i SolidWorks (Windows) | 🚧 Pågår |

Ignorerar automatiskt SolidWorks temporära `~$`-filer. Låsbara filtyper: `.sldprt`, `.sldasm`, `.slddrw`, `.step`/`.stp` och `.pdf` (stora och små bokstäver).

## Så fungerar det

MiniVault använder [Git LFS](https://git-lfs.com) och dess inbyggda **fillås** mot ett vanligt privat GitHub-repo. Varje användare loggar in med sitt eget GitHub-konto.

```mermaid
sequenceDiagram
    autonumber
    actor A as Anna
    participant GH as GitHub (privat repo)
    actor B as Bertil
    A->>GH: Checka ut fäste.sldprt (lås)
    GH-->>B: Visas som "Utcheckad av Anna"
    B-xGH: Checka ut fäste.sldprt
    Note over B: Nekas – filen är låst
    A->>A: Ändrar i SolidWorks
    A->>GH: Checka in: ladda upp ny version
    A->>GH: …och först därefter: släpp låset
    B->>GH: Hämta senaste
    GH-->>B: Ny version, skrivskyddad tills Bertil checkar ut
```

<details>
<summary><b>Teknik i korthet</b></summary>

| Del | Val |
|---|---|
| App | Electron + TypeScript + React |
| Git och Git LFS | Inbyggda via [dugite](https://github.com/desktop/dugite), samma som GitHub Desktop använder |
| Lås | Git LFS-lås (`lockable`) i GitHubs inbyggda låstjänst |
| Inloggning | GitHub device flow. Tokenen sparas med Electrons `safeStorage` (Windows DPAPI / macOS Nyckelringen) |
| Revisioner | Annoterade Git-taggar `rev/<fil>/<bokstav>` |
| Bygge | GitHub Actions → zip-filer under [Releases](https://github.com/Olsn-Dev/minivault/releases) |

Allt sker på `main`. Användaren ser aldrig grenar eller commits, bara filer, kommentarer och revisioner.
</details>

## Kom igång

### 1. Ladda ner

Hämta zip-filen för ditt system under **[Releases](https://github.com/Olsn-Dev/minivault/releases/latest)**:

| System | Fil |
|---|---|
| Windows 10/11 | `MiniVault-x.y.z-win-x64.zip` |
| Mac med Apple-chip (M1 och senare) | `MiniVault-x.y.z-mac-arm64.zip` |
| Mac med Intel-processor | `MiniVault-x.y.z-mac-x64.zip` |

### 2. Starta första gången

Appen är **inte kodsignerad med ett köpt certifikat**, eftersom sådana kostar pengar. Därför varnar Windows och macOS första gången. Det här behöver bara göras en gång.

<details>
<summary><b>🪟 Windows</b></summary>

1. Högerklicka på zip-filen → **Egenskaper** → kryssa i **Avblockera** längst ner → **OK**.
   *(Gör det innan du packar upp, annars kan Windows varna för varje fil.)*
2. Högerklicka → **Extrahera alla…** till en egen mapp, till exempel `Dokument\MiniVault`.
3. Dubbelklicka på **MiniVault.exe**.
4. Om en blå ruta visas, *"Windows skyddade datorn"*: klicka **Mer information** → **Kör ändå**.

> Lägg **inte** appen eller dina CAD-filer i en OneDrive-mapp. OneDrive och Git krockar.
</details>

<details>
<summary><b>🍎 macOS</b></summary>

1. Dubbelklicka på zip-filen och flytta **MiniVault** till mappen **Program**.
2. Öppna MiniVault. macOS säger att appen inte kan öppnas → klicka **Klar**.
3. Öppna **Systeminställningar → Integritet och säkerhet**, scrolla ner och klicka **Öppna ändå** vid MiniVault.
4. Bekräfta med ditt lösenord eller Touch ID och klicka **Öppna ändå** igen.

På Mac finns allt utom **Öppna i SolidWorks**, eftersom SolidWorks bara finns för Windows.
</details>

### 3. Logga in och välj arkiv

*Kommer med gränssnittet:* klicka **Logga in med GitHub**, skriv in koden som visas på github.com, och välj sedan lagets arkiv och en lokal mapp.

En fullständig guide för den som sätter upp laget kommer här: hur man registrerar appen hos GitHub, skapar det privata repot och bjuder in medlemmar.

## Dina filer är säkra

MiniVault är byggd för att **aldrig tappa ett arbete**:

- **Inget skrivs över utan att du godkänt det.** Har du lokala ändringar som en ny version skulle ersätta, stoppar MiniVault och frågar. Godkänner du sparas alltid en säkerhetskopia först.
- **Låset släpps först när uppladdningen lyckats.** Går nätet ner mitt i en incheckning stannar ändringen kvar hos dig, låset finns kvar och MiniVault försöker igen, även efter omstart.
- **Ingen tyst "allt är ledigt".** Om servern inte svarar visas ett fel i stället för en lista där allt ser ledigt ut.
- **Äldre versioner hämtas som kopia** och ersätter inte din arbetsfil.

Allt detta täcks av [automatiska tester](test/vault.test.ts) där två användare arbetar mot samma arkiv, inklusive simulerade nätverksavbrott. Testerna körs på både Windows och macOS vid varje ändring.

## Vanliga frågor

<details>
<summary><b>Kostar det något?</b></summary>

MiniVault är gratis. GitHub ger privata repon gratis, men **Git LFS har en gratiskvot för lagring och nedladdning** som räknas på den som äger repot. CAD-filer är stora och varje incheckad version sparas, så ett aktivt lag kan nå kvoten. Du ser förbrukningen under *Settings → Billing* på GitHub. Tips: använd **Hämta bara valda mappar** och börja gärna med ett nytt arkiv inför varje ny säsong eller nytt projekt.
</details>

<details>
<summary><b>Måste alla ha ett GitHub-konto?</b></summary>

Ja, var och en loggar in med sitt eget (gratis) konto. Det är så MiniVault vet vem som har checkat ut vad. Den som äger arkivet bjuder in de andra.
</details>

<details>
<summary><b>Kan någon som inte har tillgång till arkivet se våra filer?</b></summary>

Nej. CAD-filerna ligger i ert **privata** repo. Det här repot innehåller bara källkoden till appen.
</details>

<details>
<summary><b>Vad händer om någon glömmer att checka in innan semestern?</b></summary>

Den som har behörighet kan **tvinga upplåsning**. MiniVault varnar tydligt, eftersom personen som hade filen utcheckad då inte kan checka in sina ändringar. Ändringarna försvinner inte från den personens dator.
</details>

<details>
<summary><b>Fungerar det med Inventor, Fusion eller andra CAD-program?</b></summary>

Låsningen fungerar för alla filer med låsbara filändelser. Version 1 är anpassad för SolidWorks, men listan med filtyper är lätt att utöka.
</details>

## Kända begränsningar

- **Byt inte namn på och flytta inte filer** utanför SolidWorks. Sammanställningar refererar till filnamn. Använd *Pack and Go* om du måste.
- **Stäng filen i SolidWorks** innan du hämtar en ny version av den. Windows låter inte appen ersätta öppna filer, och MiniVault säger till om det.
- Revisionsbokstaven sparas i MiniVault och på GitHub, men skrivs inte in i SolidWorks-filens egenskaper eller ritningshuvud.
- MiniVault läser inte referenser mellan sammanställningar och detaljer. Markera själv de filer som hör ihop när du checkar in eller släpper en revision.

## Färdplan

- [x] Kärna: lås, in- och utcheckning, historik, revisioner, selektiv hämtning
- [x] Integrationstester med två användare, körs på Windows och macOS
- [x] Paketering med inbyggd Git och LFS, zip-filer via GitHub Actions
- [ ] Inloggning med GitHub (device flow)
- [ ] Välj eller skapa arkiv och lokal mapp
- [ ] Gränssnitt: fillista, knappar, automatisk uppdatering
- [ ] Historik och revisioner i gränssnittet
- [ ] Guide för att sätta upp ett lag
- [ ] Test med riktiga användare och SolidWorks på Windows

Har du förslag eller hittat ett fel? [Skapa ett ärende](https://github.com/Olsn-Dev/minivault/issues/new/choose).

## Utveckling

Kräver [Node.js](https://nodejs.org) 24 eller senare.

```bash
git clone https://github.com/Olsn-Dev/minivault.git
cd minivault
npm install
npm test        # integrationstester (två användare mot en lokal LFS-testserver)
npm start       # bygg och starta appen
```

```
src/core/     Git- och vault-logik, utan GUI (allt testbart)
src/main/     Electrons huvudprocess
src/renderer/ Gränssnittet (React)
test/         LFS-testserver med lås-API och integrationstester
```

En ny version publiceras genom att pusha en tagg, till exempel `git tag v0.2.0 && git push origin v0.2.0`. GitHub Actions bygger då och lägger ut zip-filerna. Läs [CONTRIBUTING.md](CONTRIBUTING.md) innan du skickar en ändring.

## Licens och varumärken

[MIT](LICENSE) © 2026 Alexander Olsen

MiniVault är ett fristående projekt och har ingen koppling till Dassault Systèmes, Autodesk eller GitHub. SolidWorks är ett varumärke som tillhör Dassault Systèmes. Autodesk Vault är ett varumärke som tillhör Autodesk, Inc. GitHub är ett varumärke som tillhör GitHub, Inc.
