# catalog-watcher

Obserwuje listy produktów na **Zalando** (zwykły katalog i **pre-owned**) i wysyła na Discorda:

- 🆕 **nowy produkt** (w pre-owned: z rozmiarem, bo jeden kafelek = jedna sztuka w jednym rozmiarze),
- 📉 **obniżkę ceny** produktu, który już znamy.

Działa na GitHub Actions, bez serwera i bez bazy. Stan trzyma w `state.json`, który workflow sam commituje do repo.
Uruchamiany **tylko na żądanie** (`workflow_dispatch`), np. z cron-job.org.

## Konfiguracja

1. **Secret:** Settings → Secrets and variables → Actions → `DISCORD_WEBHOOK_URL`.
2. **Uprawnienia:** jeśli commit stanu się nie uda, włącz Settings → Actions → General → Workflow permissions → *Read and write*.
3. **Watchlista:** edytuj `watchlist.json` (działa też z edytora na github.com / telefonu).

```json
{
  "watches": [
    {
      "label": "Jeffrey Campbell (pre-owned)",
      "url": "https://www.zalando.pl/kobiety-obuwie-pre-owned/jeffrey-campbell/",
      "kind": "preowned"
    },
    {
      "label": "Jeffrey Campbell",
      "url": "https://www.zalando.pl/jeffrey-campbell/",
      "kind": "catalog",
      "alerts": ["new"]
    }
  ]
}
```

| Pole | Opis |
|------|------|
| `url` | adres listy na `zalando.*` (https). Filtry ustawione na stronie (rozmiar, kolor, cena) zostają w adresie, więc możesz obserwować tylko swój rozmiar |
| `label` | nazwa w alercie |
| `kind` | `preowned` albo `catalog` (domyślnie `catalog`) |
| `alerts` | `["new", "price_drop"]` (domyślnie oba) |
| `sweep` | ile **ukrytych** produktów dociągnąć w jednym runie (0–200, domyślnie 0 = wyłączone), żeby sprawdzić ich cenę i wykryć nowości spoza widocznych 24. Patrz „Ceny ukrytych produktów” niżej |
| `pages` | ile stron pobrać, 1–20 (domyślnie 1; strona 2+ to `?p=2` — to założenie, sprawdź w trybie debug). Każda strona to osobne zapytanie z przerwą 2–5 s, więc 20 stron to ok. 1,5–2 min na jeden wpis |
| `match` | opcjonalnie: produkt trafia na listę tylko, jeśli jego URL zawiera ten tekst |
| `exclude` | opcjonalnie: lista fragmentów nazwy; produkty, których nazwa (z adresu produktu, np. „Guess Torebka Black”) zawiera któryś z nich, są pomijane. Wielkość liter i polskie znaki nie mają znaczenia. Przydatne przy filtrze „Jeden rozmiar”, który łapie też torebki i inne akcesoria, np. `["torebk", "torb", "plecak"]` |
| `autoSort` | `false` wyłącza automatyczne sortowanie (patrz niżej); domyślnie `true` |

**Sortowanie:** domyślnie pobierana jest tylko pierwsza strona, więc lista musi być posortowana od najnowszych. Do każdego adresu z watchlisty skrypt sam dopisuje `order=activation_date` (Sortuj → Nowości), więc w `watchlist.json` wklejasz zwykły link. Jeśli adres ma już własny parametr `order`, zostaje bez zmian. Gdyby Zalando nie przyjęło tego parametru na jakiejś stronie, ustaw w tym wpisie `"autoSort": false`. W logu każdego runu widać adres po tej zmianie.

## Jak to działa

- Pierwszy udany run każdego wpisu tylko **zasiewa** stan, bez alertów. Dopisanie nowej marki nie zasypie Discorda.
- Produkt, który zniknął z listy (np. sprzedany), zostaje w stanie jako ślad na 90 dni. Dzięki temu jego powrót na listę nie jest fałszywym „nowym”.
- **Blokada ze strony Zalando nie kasuje stanu** i nie wywołuje alertów. Wpis jest pomijany. Jeśli problem trwa ponad 6 godzin, dostaniesz jedno ostrzeżenie na Discordzie, a po naprawie informację o powrocie.
- Jeśli wysyłka na Discord się nie uda, alert nie jest uznany za dostarczony i zostanie ponowiony przy następnym runie.
- Jedna strona listy Zalando to do **84 produktów**, ale w HTML-u pełne dane (nazwa, cena, link) ma tylko pierwszych **24**. Resztę przeglądarka doładowuje dopiero po przewinięciu, więc bot dostaje dla nich tylko ID. Wpis z `pages: 1` widzi więc 24 najnowsze produkty, a ID pozostałych 60 zapisuje jako znane, żeby produkt, który później wejdzie do widocznej części, nie był fałszywym „nowym”. Jeśli w danym wpisie wszystkie 24 produkty okażą się nowe, na Discordzie pojawi się ostrzeżenie, że część nowości mogła się nie zmieścić. Wtedy uruchamiaj run częściej albo zwiększ w tym wpisie `"pages"`.
- **Obniżki cen działają domyślnie tylko dla produktów, które w danym runie mają pełne dane**, czyli dla pierwszych 24 z każdej pobranej strony (ok. 29% listy), a nie dla ukrytych 60. Resztę obejmuje opcja `sweep` (niżej). Produkt spoza zakresu `pages` w ogóle nie jest sprawdzany. Nowości wykrywane są poprawnie niezależnie od `pages`, bo lista jest sortowana od najnowszych i nowy produkt zawsze ląduje na górze pierwszej strony. Większe `pages` pilnuje cen większej części listy, ale kosztuje jedno zapytanie do Zalando na stronę i zwiększa ryzyko blokady. Jeśli któraś z dalszych stron się nie pobierze, bot używa tego, co zdążył pobrać.
- **Zwiększenie `pages` w już zasianym wpisie** nie zasypie Discorda: pierwszy run z szerszym zakresem tylko zasiewa produkty z nowych stron (w `state.json` pojawia się pole `pages`), a alerty o nowościach i obniżkach wracają od następnego runu. W tym jednym runie nie przyjdą więc też alerty o produktach z pierwszej strony.
- Nazwa produktu w alercie pochodzi z adresu produktu (np. „Jeffrey Campbell Pre-owned Botki”), a opis ze zdjęcia jest pokazany pod nią.
- `state.json` zmienia się tylko, gdy coś się zmieni (data „ostatnio widziany” ma dokładność do dnia), więc nie ma commitów przy każdym runie.

## Wywołanie z cron-job.org

```
POST https://api.github.com/repos/<twój-login>/catalog-watcher/actions/workflows/watch.yml/dispatches
Authorization: Bearer <TOKEN>
Accept: application/vnd.github+json
X-GitHub-Api-Version: 2022-11-28
Body: {"ref":"main"}
```

Poprawna odpowiedź to `204`. Token: **fine-grained PAT** ograniczony do tego jednego repo, z uprawnieniem **Actions: Read and write** i datą wygaśnięcia. Zanotuj ją, bo po wygaśnięciu cron zacznie dostawać `401`, a alerty przestaną przychodzić. Włącz w cron-job.org powiadomienia o błędach.

Przy prywatnym repo masz 2000 min Actions miesięcznie, a run to ok. minuty, więc nie ustawiaj interwału krótszego niż 30 min.

## Pierwsze uruchomienie (ważne)

Parser był testowany na HTML-u odtworzonym z wyglądu stron, nie na żywych stronach Zalando. Zanim ustawisz cron:

1. Actions → *Watch Zalando* → *Run workflow* z zaznaczonym **debug**.
2. Otwórz log. Dla każdego wpisu zobaczysz `source`, liczbę znalezionych produktów i pierwsze 5 pozycji. Pełny HTML jest w artefakcie `debug-html`.
3. Sprawdź, czy liczba produktów, ceny i rozmiary zgadzają się ze stroną. Jeśli nie, wklej log, a poprawię parser.
4. Uruchom zwykły run (zasiew stanu), a dopiero potem włącz cron.

`debug` i `dry_run` (alerty tylko w logu) nic nie wysyłają i nie zapisują stanu.

## Lokalnie

```bash
npm ci
npm test
DISCORD_WEBHOOK_URL=... npm run check
npm run check:dry   # bez wysyłania i zapisu
npm run debug       # zapisuje HTML do debug/
```

## Gdy Zalando blokuje Actions

Akamai potrafi blokować adresy IP chmury (w tym GitHub Actions). Skrypt używa `impit` (odcisk TLS/HTTP2 przeglądarki) i ponawia próby z rotacją profilu, ale to nie daje gwarancji. Jeśli blokady będą częste, zmień w `watch.yml` `runs-on: ubuntu-latest` na `runs-on: self-hosted` i uruchom [runner](https://docs.github.com/actions/hosting-your-own-runners) na domowym IP (np. Raspberry Pi).

## Ceny ukrytych produktów (`sweep`)

Zalando renderuje w HTML pełne dane tylko dla ok. 24 z 84 produktów na stronie, a resztę przeglądarka dociąga osobnym zapytaniem GraphQL (jedno na produkt). Definicja tego zapytania jest w hydratacji strony, więc bot może je powtórzyć dla ukrytych ID. Włącza to pole `sweep` we wpisie, np. `"pages": 20, "sweep": 60`:

- Co run bot bierze najwyżej `sweep` ukrytych produktów: **najpierw nieznane** (mogą być nowościami, dostają alert „nowy” ze szczegółami z karty), potem te, których cenę widział **najdawniej** (pole `pricedAt` w `state.json`). Lista jest więc obejmowana po kilku dniach, a pojedynczy run robi tylko kilkadziesiąt zapytań. Przykład: 1000 ukrytych produktów i `sweep: 60` to pełny przegląd co ok. 17 runów.
- Obniżka wykryta w ten sposób daje zwykły alert 📉. Pierwsze szczegóły produktu znanego dotąd tylko z ID zapisują cenę bez alertu.
- Zapytania idą z przerwą 0,4–0,9 s. Po 3 porażkach z rzędu bot przerywa sprawdzanie (prawdopodobna blokada), a reszta czeka na następny run. Błąd sprawdzania nigdy nie psuje głównego przebiegu.
- Jeśli w HTML nie ma definicji zapytania, `sweep` jest pomijany z ostrzeżeniem w logu.
- To **prywatne API Zalando** (używane przez ich własną stronę). Może się zmienić bez uprzedzenia, wtedy `sweep` przestanie działać, a reszta bota dalej będzie działać jak przed włączeniem tej opcji.
- Cena z karty (`displayPrice.trackingCurrentAmount`) jest tą samą ceną, którą widać na kafelku; porównanie dla 24 widocznych produktów sprawdza narzędzie diagnostyczne „🔎 Diagnostyka listingu”.
