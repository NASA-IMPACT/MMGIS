<hr>
<div align="center">
  <h1 align="center">
      VEDA Visualization Framework
  </h1>
</div>

<pre align="center">A plugin-first framework for building cloud-optimized Earth data visualizations</pre>

![NASA Disasters Program dashboard built with VEDA Visualization Framework](docs/assets/images/disasters-dashboard.jpg)

<p align="center"><em>The NASA Disasters Program dashboard, built with VEDA Visualization Framework.</em></p>


## What it is

VEDA Visualization Framework lets teams build spatial dashboards for Earth science data by putting plugins together instead of writing a new app each time. A dashboard is a map, the data layers on it, and a set of plugins arranged around it: a timeline, a layer manager, a chart, an area-of-interest picker and so on. You configure all of it in the Configure page, with no code, and you can publish the finished dashboard as a static site.

The framework works with cloud-optimized data served by external services: Cloud Optimized GeoTIFFs through TiTiler, vector tiles, GeoJSON and OGC services, and STAC catalogs. It doesn't bundle those services. You give each one by its URL.

---

## Plugins come first

Plugins are what dashboards are made of. The core supplies the map, layers, time and layout, and plugins do everything else:

- **They talk through the event bus, not through each other.** Plugins publish events and answer requests on `window.mmgisAPI` (`on`, `emit`, `request`). They don't import one another or reach into the core. Two plugins that do the same job can be swapped without changing any code. See the [Event Bus API](docs/pages/APIs/JavaScript/Main/Event-Bus-API.md).
- **The core reaches every map engine through one interface.** Map engines (deck.gl, Leaflet) sit behind a shared adapter, so a plugin that uses that interface works on any engine.
- **They can be placed anywhere.** A plugin renders into whatever container the layout gives it: a side panel, a floating panel or a region over the map. It isn't tied to a fixed slot.
- **They wire together.** One plugin's output feeds another's input. For example, AOI publishes an area, FetchStats requests statistics for that area, and Chart draws them. FetchTimeseries feeds SeriesChart the same way.
- **They describe their own settings.** Each plugin ships a `config.json` with its options and defaults. The Configure page builds its forms from that file, so people who don't code can set plugins up.

To write a plugin, start with the [modern tool pattern](src/essence/Tools/MODERN_TOOL_PATTERN.md) and the [plugin communication ADR](docs/adr/20260209-plugin-communication-model.md).

_A plugin SDK and a marketplace for sharing plugins are planned._

---

## Features

- **Flexible layout:** plugins can go in side panels, floating panels or regions over the map, instead of fixed slots. Several panels can be open at once, each can be minimized or closed, and floating panels take an offset for each side.
- **Pluggable map engines:** the core reaches every map engine through one adapter interface. Each mission picks its engine (deck.gl or Leaflet), and a plugin that uses the interface works on any engine.
- **Themes, styling and branding:** dashboards ship with a default theme that complies with the NASA Horizon Design System (HDS), and you can create your own by changing the USWDS design tokens. You can also brand each dashboard with its own logo and link, a tag, a favicon and a page title.
- **Static dashboard publishing:** a finished mission can be built into a static bundle and served from S3 and CloudFront, with no backend. This is the `lean` deployment mode.
- **Configurable applications:** each dashboard is set up in the Configure page, with no code:
  - **Basemaps:** switch between basemap styles, and turn groups of basemap layers on and off.
  - **Layers:** raster and vector layers, grouped and ordered, with opacity, colormaps and value-based styling that viewers can change while they use the dashboard.
  - **Data:** cloud-optimized sources reached by URL, such as Cloud Optimized GeoTIFFs through TiTiler, vector tiles, GeoJSON, WMS/WMTS/XYZ and STAC. Layers can be time-enabled and step through time.

---

## Installation

### Requirements

- [Node.js 20+](https://nodejs.org/en/download/)
- [Docker](https://docs.docker.com/get-docker/). It runs the PostgreSQL and PostGIS database.

### Setup

1. Clone the repo and install its dependencies:

   ```bash
   git clone git@github.com:NASA-IMPACT/veda-viz-framework.git
   cd veda-viz-framework
   npm ci
   ```

   Don't use `--legacy-peer-deps`, because it drops the deck.gl peer packages.

1. Build the themes. This copies the font and image assets out of `node_modules` and compiles the theme SCSS into `public/css/`:

   ```bash
   npm run build:themes
   ```

   Run it again after you change a theme's SCSS.

1. Create your `.env` file:

   ```bash
   cp sample.env .env
   ```

   Set the database values. `docker-compose.db.yml` creates its database from them:

   ```
   DB_NAME=mmgis
   DB_USER=mmgis
   DB_PASS=mmgis
   ```

   Set `MAPBOX_TOKEN` if you want the basemaps to render. `MMGIS_DEPLOYMENT_MODE` defaults to `full`; set it to `lean` for the static-publishing deployment.

1. Seed the baseline database. It creates an admin account (`admin` / `admin`) and the `full-demo` mission:

   ```bash
   npm run db:start
   .claude/skills/mmgis-deployment/scripts/seed-template-db.sh
   ```

   You can skip this step. If you do, open `http://localhost:8888/configure` after the first start and sign up. The first account becomes the administrator.

1. Start the app:

   ```bash
   npm start
   ```

   `npm start` starts the database container if it isn't running, creates the schema and starts the server. In development the API runs on `PORT` (8888) and the dashboard is served on `PORT+1` (8889) with hot reloading.

1. Open `http://localhost:8888/configure` to build missions. Open `http://localhost:8888` to view them.

To run several deployments side by side, for example one per git worktree, see the [local deployment guide](.claude/skills/mmgis-deployment/SKILL.md).

### Other commands

| Command | What it does |
|---|---|
| `npm run db:start` / `npm run db:stop` | Start or stop the database container |
| `npm run build:themes` | Copy the theme assets and compile the theme CSS |
| `npm run start:no-docker` | Start against a database that is already running |
| `npm run build` then `npm run start:prod` | Make a production build and serve it |
| `npm run test:unit` | Unit tests (Vitest) |
| `npm run test:e2e` | End-to-end tests (Playwright) |
| `npm run typecheck` | TypeScript check |

---

## Documentation

- [Event Bus API](docs/pages/APIs/JavaScript/Main/Event-Bus-API.md): how plugins communicate
- [Modern tool pattern](src/essence/Tools/MODERN_TOOL_PATTERN.md): how to write a plugin
- [Architecture decision records](docs/adr/): layout, map engines, styling, plugin communication and generated configs
- [Infrastructure](docs/infrastructure/README.md): AWS deployment and the publishing pipeline
- [Vision](vision.md): where the project is going

---

### License: Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

Copyright (c) 2024, California Institute of Technology ("Caltech"). U.S. Government sponsorship acknowledged.

All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

- Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.
- Redistributions must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.
- Neither the name of Caltech nor its operating division, the Jet Propulsion Laboratory, nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

---
