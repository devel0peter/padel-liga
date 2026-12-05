# Változásnapló

## 1.0.0 – 2026-12-05

### Újdonságok
- Dedikált **Körváltás** szervezői oldal a kör előnézetével, szerkeszthető tervezettel, divíziók szerinti bontással és színezett mozgási okokkal ([#464](https://github.com/devel0peter/padel-liga/issues/464)).
- Kézi, azonnali eredmény-emlékeztető küldése meccsenként vagy egyben a szervezői kör oldalon, megerősítéssel és 6 órás védelemmel ([#459](https://github.com/devel0peter/padel-liga/issues/459)).
- Megjelenő verziószám az app minden oldalán (helyi fejlesztésben `dev` jelöléssel) és kiadási változásnapló ([#311](https://github.com/devel0peter/padel-liga/issues/311)).

### Változások
- A körváltás megtartja a helyezésen alapuló 1 fel / 1 le rendszert, üres helyeken pótfeljutással, Élő-újrarendezés nélkül, új párokkal a megfelelő divízió alján rugalmas 3-as csoportokkal ([#463](https://github.com/devel0peter/padel-liga/issues/463)).
- A `Várakozók` fülön a szervezők közvetlenül látják a várakozó párok és egyedüliek e-mail-címeit, valamint gyors „Levél a párnak” hivatkozást kapnak ([#458](https://github.com/devel0peter/padel-liga/issues/458)).
- A 403-as hibaoldal jelzi, ha egy oldal kizárólag adminnak szól; a `Felhasználók` táblázat 1280px-en és 390px-en is kifér ([#343](https://github.com/devel0peter/padel-liga/issues/343)).
- Napi R2 adatbázis-mentés kiegészítve 50 fájlos biztonsági felső korláttal és figyelmeztető naplózással, valamint teljes Cloudflare free-tier leltárral ([#288](https://github.com/devel0peter/padel-liga/issues/288)).

### Javítások
- Az eredmény-emlékeztető e-mail feltünteti a leegyeztetett időpontot, az ellenfeleket, az okot, a működő meccs-linket, és egyértelműen jelzi, hogy válaszlevél helyett a linken kell beírni az eredményt; a szervezőket a meccs linkje átirányítja a szervezői meccs-oldalra ([#462](https://github.com/devel0peter/padel-liga/issues/462)).
- E2E- és naplózás-stabilitási javítások (`SQLITE_BUSY` újrapróbálkozás, első szezonos belépési órajel-védelem) ([#343](https://github.com/devel0peter/padel-liga/issues/343)).

Korábbi kiadások: lásd a [release PR-eket](https://github.com/devel0peter/padel-liga/pulls?q=is%3Apr+base%3Amain+is%3Amerged).
