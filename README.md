# catalog-watcher

Obserwuje listy produktów na **Zalando** (zwykły katalog i **pre-owned**) i wysyła na Discorda alert 🆕 o każdym **nowym produkcie**: z ceną i rozmiarem (w pre-owned jeden kafelek = jedna sztuka w jednym rozmiarze). Zmian cen nie śledzi.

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
      "kind": "catalog"
    }
  ]
}
```

| Pole | Opis |
|------|------|
| `url` | adres listy na `zalando.*` (https). Filtry ustawione na stronie (rozmiar, kolor, cena) zostają w adresie, więc możesz obserwować tylko swój rozmiar |
| `label` | nazwa w alercie |
| `kind` | `preowned` albo `catalog` (domyślnie `catalog`) |
| `match` | opcjonalnie: produkt trafia na listę tylko, jeśli jego URL zawiera ten tekst |
| `exclude` | opcjonalnie: lista fragmentów nazwy; produkty, których nazwa (z adresu produktu, np. „Guess Torebka Black”) zawiera któryś z nich, są pomijane. Wielkość liter i polskie znaki nie mają znaczenia. Przydatne przy filtrze „Jeden rozmiar”, który łapie też torebki i inne akcesoria, np. `["torebk", "torb", "plecak"]` |
| `autoSort` | `false` wyłącza automatyczne sortowanie (patrz niżej); domyślnie `true` |

**Sortowanie:** nowości szukamy od początku listy, więc musi być posortowana od najnowszych. Do każdego adresu z watchlisty skrypt sam dopisuje `order=activation_date` (Sortuj → Nowości), więc w `watchlist.json` wklejasz zwykły link. Jeśli adres ma już własny parametr `order`, zostaje bez zmian. Gdyby Zalando nie przyjęło tego parametru na jakiejś stronie, ustaw w tym wpisie `"autoSort": false`. W logu każdego runu widać adres po tej zmianie.

## Jak to działa

- Pierwszy udany run każdego wpisu tylko **zasiewa** stan, bez alertów. Dopisanie nowej marki nie zasypie Discorda.
- Produkt, który zniknął z listy (np. sprzedany), zostaje w stanie jako ślad na 90 dni. Dzięki temu jego powrót na listę nie jest fałszywym „nowym”.
- **Blokada ze strony Zalando nie kasuje stanu** i nie wywołuje alertów. Wpis jest pomijany. Jeśli problem trwa ponad 6 godzin, dostaniesz jedno ostrzeżenie na Discordzie, a po naprawie informację o powrocie.
- Jeśli wysyłka na Discord się nie uda, alert nie jest uznany za dostarczony i zostanie ponowiony przy następnym runie.
- **Stan to zbiór ID produktów.** Produkt jest „nowy”, gdy jego ID nie ma w `state.json`. Dla każdego ID zapisujemy tylko nazwę (jeśli ją znamy) i daty pierwszego i ostatniego zobaczenia. Cen nie zapisujemy ani nie porównujemy, więc obniżek nie ma. Cena jest tylko w alercie nowego produktu.
- **Jedna strona listy Zalando to do 84 produktów, ale w HTML-u pełne dane (nazwa, cena, link) ma tylko pierwszych 24.** Resztę przeglądarka doładowuje po przewinięciu, więc bot dostaje dla niej tylko ID. Dlatego każdy run robi tak:
  1. Pobiera pierwszą stronę i porównuje **ID wszystkich jej produktów** (84) ze stanem.
  2. Nowe produkty z widocznych 24 dostają alert od razu. Dla nowych produktów, które mają tylko ID, bot **dociąga szczegóły po ID** zapytaniem GraphQL o kartę produktu (nazwa, cena, rozmiar, zdjęcie), a potem wysyła alert.
  3. Jeśli na stronie **nie ma ani jednego znanego produktu** (wszystkie są nowe), bot pobiera kolejną stronę (`?p=2`) i powtarza to, aż trafi na stronę ze znanym produktem. Lista jest posortowana od najnowszych, więc wszystko nad znanym produktem jest nowe.
  4. Przeglądanie kończy się najpóźniej po **5 stronach** (`MAX_CRAWL_PAGES`). Jeśli i tam nie ma żadnego znanego produktu, na Discordzie pojawia się ostrzeżenie, że część nowości mogła zostać pominięta. Wtedy uruchamiaj run częściej.
- **Zasiew** (pierwszy run wpisu) pobiera tylko pierwszą stronę i zapisuje wszystkie jej ID po cichu: bez alertów, bez zapytań o karty i bez przechodzenia dalej.
- **Limity i błędy szczegółów.** Jeden run dociąga najwyżej 60 kart na wpis, z przerwą 0,4–0,9 s. Po 3 porażkach z rzędu bot przerywa (prawdopodobna blokada). Produkt, którego szczegółów nie udało się pobrać, **nie trafia do stanu**, więc następny run spróbuje ponownie i alert nie przepadnie. Jeśli w HTML nie ma definicji zapytania o kartę, nowe produkty bez szczegółów czekają tak samo, a w logu pojawia się ostrzeżenie.
- Produkty odrzucone przez `match`/`exclude` są zapisywane jako znane (bez alertu), żeby nie pytać o nie w kółko.
- To **prywatne API Zalando** (używane przez ich własną stronę). Może się zmienić bez uprzedzenia. Wtedy nowe produkty widoczne w HTML (pierwsze 24) nadal będą wykrywane, a te z samym ID czekają, aż zapytanie znów zadziała.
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
