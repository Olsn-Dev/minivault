# Ändringslogg

Alla viktiga ändringar i MiniVault listas här.

## [Ej släppt]

### Tillagt
- Kärnmodul: checka ut, checka in (kommentar krävs), ångra utcheckning, tvinga upplåsning.
- Lås släpps först när uppladdningen lyckats, och avbrutna incheckningar återupptas automatiskt.
- Hämta senaste stoppar och frågar innan lokala ändringar skrivs över, och sparar alltid en säkerhetskopia.
- Historik per fil och hämtning av äldre version som kopia.
- Revisioner per fil (A, B, C … utan I, O, Q, S, X, Z) som Git-taggar.
- Hämtning av bara valda mappar.
- Inbyggd Git och Git LFS, zip-filer för Windows och macOS via GitHub Actions.
- 16 integrationstester med två användare mot en lokal LFS-testserver.
