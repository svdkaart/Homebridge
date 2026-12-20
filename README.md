# Klimaat thuis (Homebridge)

Web-app die draait op je Raspberry Pi naast Homebridge. Hij regelt je Nest (cv op gas) en je airco's samen op een schema.

Voorbeeld: elke dag van 17:00 tot 20:00 is het 20,5°C in elke kamer. De Nest doet de basis, de airco's springen bij in kamers die achterblijven.

## Wat de app doet

- Leest elke minuut de temperatuur per kamer uit Homebridge.
- Zet de Nest op de doeltemperatuur tijdens het schema, en op de nachtstand daarbuiten.
- Zet per kamer de airco op verwarmen als die kamer achterblijft. Is de kamer op temperatuur, dan gaat de airco weer uit.
- Begint op tijd met voorverwarmen, zodat het om 17:00 al warm is. De app leert per kamer hoe snel die opwarmt en past de starttijd daarop aan.
- Laat een airco minimaal 15 minuten in dezelfde stand, zodat de compressor niet steeds aan en uit gaat.
- Zet alleen airco's uit die de app zelf heeft aangezet. Zet je een airco met de hand aan, dan blijft die aan.
- Pas je een airco met de hand aan terwijl de app hem regelt, dan pauzeert de app die kamer 3 uur.
- Slaat alle metingen op en toont ze in een grafiek (6 uur, 24 uur, 7 dagen).
- Koelen in de zomer kan ook. Zet dat aan in de instellingen.

## Strategieën

| Strategie | Nest | Airco gaat aan bij |
|---|---|---|
| Cv eerst | doel | 1,0°C te koud |
| Hybride (standaard) | doel | 0,5°C te koud |
| Airco eerst | doel min 1°C, als achtervang | 0,2°C te koud |
| Alleen airco | blijft op nachtstand | 0,2°C te koud |

| Slim op prijs | kiest zelf | afhankelijk van de prijs |

## Slim op prijs (Frank Energie)

Deze functie staat standaard uit. De app maakt dan geen verbinding met Frank Energie, en de kaart Energie en de strategie "Slim op prijs" zijn verborgen. Aanzetten doe je in `config.json`:

```json
"prices": { "enabled": true }
```

Met de strategie "Slim op prijs" kiest de app elke minuut de goedkoopste warmtebron.

- De app haalt elk uur de dynamische stroom- en gasprijzen op bij Frank Energie. Daar is geen account voor nodig.
- Warmte uit de cv kost: gasprijs / (9,77 kWh per m³ x 90% rendement).
- Warmte uit de airco kost: stroomprijs / rendement (COP). De COP hangt af van de buitentemperatuur: 4,0 bij 7°C en 2,5 bij -7°C.
- Is de airco goedkoper, dan werkt de app als "Airco eerst". Is gas goedkoper, dan als "Cv eerst".
- Er zit 5% marge in, zodat de app niet steeds wisselt.
- Werkt de prijs-API niet, dan rekent de app met de vaste prijzen uit `prices.fallback`.

Voorbeeld: stroom 25 ct en gas € 1,30. Warmte uit de cv kost 14,8 ct per kWh. Bij 7°C buiten kost warmte uit de airco 6,3 ct per kWh. De airco is dan ruim twee keer goedkoper.

Zet in `config.json` de naam van je buitensensor bij `outdoorSensor`. Zonder buitensensor rekent de app met een COP van 3,5.

Test de koppeling met Frank Energie:

```bash
npm run prijzen
```

## Wat je nodig hebt

- Raspberry Pi met Homebridge en de Homebridge UI (homebridge-config-ui-x).
- Je Nest en airco's zichtbaar in Homebridge. De airco's als HeaterCooler of Thermostat, zoals de meeste airco-plugins doen.
- Node.js 18 of nieuwer. Homebridge gebruikt dit al, dus het staat op je Pi.

## Installatie op de Raspberry Pi

1. Zet in de Homebridge UI "insecure mode" aan. Zonder dit kan de app je apparaten niet aansturen.
   - Homebridge UI, Instellingen (tandwiel), Homebridge Settings, "Homebridge Insecure Mode" aan.
   - Herstart Homebridge.

2. Zet de app op de Pi:

   ```bash
   cd /home/pi
   git clone -b claude/serene-clarke-jehv0j https://github.com/svdkaart/Homebridge.git klimaat
   cd klimaat
   cp config.example.json config.json
   nano config.json
   ```

3. Vul in `config.json` in:
   - `homebridge.url`: het adres van je Homebridge UI, bijvoorbeeld `http://localhost:8581` als de app op dezelfde Pi draait.
   - `homebridge.username` en `password`: je inlog van de Homebridge UI.
   - `thermostat.name`: de naam van je Nest zoals die in Homebridge staat.
   - `rooms`: per verdieping de naam van de airco zoals in Homebridge. Hoofdletters maken niet uit.
   - Heb je een losse temperatuursensor in een kamer, zet de naam dan bij `sensor`. Die meet beter dan de airco, want een airco meet bij het plafond.
   - Hangt de Nest in een kamer, zet bij die kamer `"useThermostatSensor": true`.
   - `webPassword`: optioneel wachtwoord voor het dashboard.

4. Test de app:

   ```bash
   npm start
   ```

   Open `http://<ip-van-je-pi>:3000` op je telefoon. Zie je bij een kamer "Airco niet gevonden", controleer dan de naam in `config.json`.

5. Laat de app automatisch starten:

   ```bash
   sudo cp deploy/klimaat.service /etc/systemd/system/
   sudo sed -i "s#/usr/bin/node#$(which node)#" /etc/systemd/system/klimaat.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now klimaat
   journalctl -u klimaat -f
   ```

   Gebruik je een andere gebruiker dan `pi`, pas dan `User` en de paden in het service-bestand aan.

6. Op je iPhone: open de pagina in Safari, tik op Delen, "Zet op beginscherm". Dan staat hij als app op je telefoon.

## Afwezig: niet stoken als niemand thuis is

De app kan zelf zien dat niemand thuis is. Dan gaan de airco's uit en gaat de Nest op Eco. Komt er iemand thuis, dan gaat de Nest weer uit Eco en volgt de app het schema.

Zet in `config.json`:

```json
"away": {
  "presenceSensors": ["Marcel thuis", "Annet thuis"],
  "ecoSwitch": "Family Room Eco"
}
```

- `presenceSensors`: aanwezigheidssensoren uit Homebridge, één per persoon. Bijvoorbeeld van de plugin homebridge-people, die kijkt of je telefoon op de wifi zit. Zijn alle sensoren "niemand", dan is het huis leeg.
- `ecoSwitch`: de Eco-schakelaar van je Nest, als je Nest-plugin die in Homebridge zet.
- Zet de Nest zelf Eco aan, bijvoorbeeld via Home/Away Assist van Google, dan ziet de app dat ook als afwezig.
- Vindt de app een sensor niet, dan neemt hij aan dat er iemand thuis is. Liever te warm dan te koud.
- `temperature`: de temperatuur van de Nest als niemand thuis is, bijvoorbeeld 15. Zonder deze regel gebruikt de app de temperatuur voor buiten het schema.

### De knop Afwezig

De knop Afwezig op het dashboard is een reserve voor als je sensor het mis heeft. De app houdt het huis dan op de afwezig-temperatuur. De knop gaat vanzelf uit zodra een sensor van "niemand" naar "iemand thuis" springt. Je kunt hem ook zelf uitzetten.

### Met de Apple Home-app

Heeft je Nest-plugin geen Eco-schakelaar, gebruik dan de thuis/afwezig-functie van Apple Home:

1. Installeer in Homebridge de plugin homebridge-dummy en maak een schakelaar "Iemand thuis". Zet "stateful" aan, zodat hij zijn stand onthoudt.
2. Maak in de Home-app twee automatiseringen:
   - "Als de eerste persoon thuiskomt": zet "Iemand thuis" aan.
   - "Als de laatste persoon vertrekt": zet "Iemand thuis" uit.
3. Zet in `config.json`: `"away": { "presenceSensors": ["Iemand thuis"], "temperature": 15 }`.

Hiervoor heb je een woninghub nodig (Apple TV of HomePod), en moeten alle bewoners lid zijn van je woning in de Home-app met locatie aan.

Met `npm run apparaten` zie je welke schakelaars en sensoren er zijn.

## App uitzetten en zelf bedienen

Bovenaan het dashboard staat de knop "Zet app uit". Tik erop om de app uit te zetten. De knop heet daarna "Zet app aan".

- De app zet alleen de airco's uit die hij zelf aanzette.
- Daarna stuurt hij niets meer aan: geen Nest, geen airco's, geen Eco.
- Je bedient de Nest en de airco's dan zelf, bijvoorbeeld in de Nest-app of Apple Home.
- De app blijft wel meten, zodat de grafiek doorloopt.
- Hij blijft uit, ook na een herstart, tot je op "Zet app aan" of "Weer aanzetten" tikt.

## Uitproberen zonder Pi

```bash
npm run demo
```

Open `http://localhost:3000`. Je ziet een gesimuleerd huis met een Nest en vier airco's. De tijd loopt 60 keer sneller en start om 15:30, zodat je het voorverwarmen en de periode van 17:00 tot 20:00 ziet.

## Tests

```bash
npm test
```

## Instellingen in config.json

Onder `settings.tuning` kun je fijnregelen:

- `aircoOffset` (1,0): hoeveel graden hoger de airco wordt gezet dan het doel. Een airco meet aan het plafond en schakelt anders te vroeg af.
- `maxPreheatMinutes` (120): nooit eerder dan dit beginnen met opwarmen.
- `defaultRate` (1,5): aangenomen opwarmsnelheid in °C per uur, tot de app hem heeft geleerd.
- `minCycleMinutes` (15): minimale tijd dat een airco aan of uit blijft.

Het schema, de strategie en de nachttemperatuur pas je aan in het dashboard. Die worden bewaard in `data/state.json`.

## Goed om te weten

- De app verandert de modus van de Nest niet. Staat de Nest uit (zomer), dan laat de app hem met rust.
- Staat je Nest in Eco-stand, dan weigert Google een nieuwe doeltemperatuur. Je ziet dat als foutmelding in het dashboard.
- Metingen worden 90 dagen bewaard in de map `data`.
- De app praat alleen met je eigen Homebridge in je eigen netwerk. Er gaat niets naar internet.

## Mappen

```
src/controller.js  regel-logica (wanneer moet wat aan)
src/schedule.js    schema
src/service.js     regelkring: ophalen, beslissen, aansturen, opslaan
src/devices.js     vertaling naar HomeKit-characteristics
src/homebridge.js  koppeling met de Homebridge UI API
src/demo.js        gesimuleerd huis voor de demo
src/server.js      webserver en API
public/            dashboard
test/              tests
```
