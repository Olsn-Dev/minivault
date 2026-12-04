# Säkerhet

## Rapportera ett säkerhetsproblem

Rapportera säkerhetsproblem **privat** via [GitHub Security Advisories](https://github.com/Olsn-Dev/minivault/security/advisories/new), inte som ett publikt ärende. Du får svar så snart som möjligt.

## Hur MiniVault hanterar inloggning

- Inloggning sker med GitHubs *device flow*. Appen ser aldrig ditt lösenord.
- Appen innehåller inga hemligheter. Det publika *client id* som finns i koden är inte hemligt.
- Din token sparas krypterad med operativsystemets nyckelhanterare (Windows DPAPI / macOS Nyckelringen) via Electrons `safeStorage`.
- Tokenen skickas till Git via miljövariabler och syns därför inte i processlistan. Den skrivs aldrig till loggfiler eller till Gits konfigurationsfiler.
- Dina CAD-filer skickas bara mellan din dator och ditt privata GitHub-repo.

## Versioner som stöds

Bara den senaste versionen under [Releases](https://github.com/Olsn-Dev/minivault/releases) får säkerhetsrättelser.
