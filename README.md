<h1 align="center">VEDA Visualization Framework</h1>

<p align="center">A plugin-first framework for building Earth data visualizations</p>

<p align="center">
  <a href="#overview">Overview</a> ·
  <a href="#plugin-first-architecture">Plugins</a> ·
  <a href="#features">Features</a> ·
  <a href="#installation">Installation</a> ·
  <a href="#documentation">Documentation</a>
</p>

<p align="center">
  <img src="docs/assets/images/disasters-dashboard.jpg" alt="NASA Disasters Program dashboard built with VEDA Visualization Framework" width="100%">
  <br>
  <em>The NASA Disasters Program dashboard, built with the VEDA Visualization Framework.</em>
</p>

---

## Overview

VEDA Visualization Framework enables teams to build spatial dashboards for Earth science data by assembling plugins rather than developing a new application for each use case. A dashboard consists of a map, its data layers and a set of plugins arranged around it, such as a timeline, a layer manager, a chart and an area-of-interest selector. Dashboards are configured in the Configure page, without code, and a finished dashboard can be published as a static site.

The framework supports a range of data sources, for example Cloud Optimized GeoTIFFs (through TiTiler), vector tiles, GeoJSON, WMS/WMTS/XYZ services and STAC catalogs.

---

## Plugin-first architecture

Plugins are the building blocks of a dashboard. The core provides the map, layers, time and layout; plugins provide all other functionality:

- **Event-based communication.** Plugins publish events and respond to requests through `window.mmgisAPI` (`on`, `emit`, `request`). They do not import one another or access core internals, so two plugins that perform the same function can be exchanged without code changes. See the [Event Bus API](docs/pages/APIs/JavaScript/Main/Event-Bus-API.md).
- **Engine-independent rendering.** Map engines (deck.gl, Leaflet) sit behind a shared adapter interface, so a plugin written against that interface works with any engine.
- **Configurable placement.** The person building the dashboard chooses each plugin's placement in the Configure page: a side panel, a floating panel or a region over the map. A plugin renders into the container the layout assigns to it and is not bound to a fixed slot.
- **Composable plugins.** The output of one plugin serves as the input of another. For example, `AOI` publishes an area, `FetchStats` requests statistics for that area, and `Chart` renders them. `FetchTimeseries` supplies `SeriesChart` in the same manner.
- **Self-describing configuration.** Each plugin includes a `config.json` that declares its options and defaults. The Configure page generates its forms from that file, so plugins can be configured without code.

To develop a plugin, refer to the [modern tool pattern](src/essence/Tools/MODERN_TOOL_PATTERN.md) and the [plugin communication ADR](docs/adr/20260209-plugin-communication-model.md).

> [!NOTE]
> A plugin SDK and a marketplace for sharing plugins are planned.

---

## Features

- **Flexible layout.** Plugins can be placed in side panels, floating panels or regions over the map rather than in fixed slots. Multiple panels can be open simultaneously, each can be minimized or closed, and floating panels accept an offset for each side.
- **Pluggable map engines.** The core accesses every map engine through a single adapter interface. Each mission selects its engine (deck.gl or Leaflet), and a plugin written against the interface works with any engine.
- **Themes, styling and branding.** Dashboards include a default theme that complies with the NASA Horizon Design System (HDS). Custom themes can be created by modifying the USWDS design tokens. Each dashboard can also be branded with its own logo and link, a tag, a favicon and a page title.
- **Static dashboard publishing.** A finished mission can be built into a static bundle and served from S3 and CloudFront without a backend. This is the `lean` deployment mode.
- **Configurable applications.** Each dashboard is configured in the Configure page, without code:
  - **Basemaps.** Selection among basemap styles, and enabling or disabling of basemap layer groups.
  - **Layers.** Raster and vector layers, grouped and ordered, with opacity, colormaps and value-based styling that viewers can adjust while using the dashboard.
  - **Data.** A range of sources, such as Cloud Optimized GeoTIFFs through TiTiler, vector tiles, GeoJSON, WMS/WMTS/XYZ and STAC. Layers can be time-enabled and stepped through time.

---

## Installation

### Requirements

- [Node.js 20+](https://nodejs.org/en/download/)
- [Docker](https://docs.docker.com/get-docker/), which runs the PostgreSQL and PostGIS database.

### Setup

1. Clone the repository and install its dependencies:

   ```bash
   git clone git@github.com:NASA-IMPACT/veda-viz-framework.git
   cd veda-viz-framework
   npm ci
   ```

   Do not use `--legacy-peer-deps`, because it omits the deck.gl peer packages.

1. Build the themes. This copies the font and image assets out of `node_modules` and compiles the theme SCSS into `public/css/`:

   ```bash
   npm run build:themes
   ```

   Run this command again after changing a theme's SCSS.

1. Create the `.env` file:

   ```bash
   cp sample.env .env
   ```

   Set the database values. `docker-compose.db.yml` creates its database from them:

   ```
   DB_NAME=veda
   DB_USER=veda
   DB_PASS=veda
   ```

   Set `MAPBOX_TOKEN` for the basemaps to render. `MMGIS_DEPLOYMENT_MODE` defaults to `full`; set it to `lean` for the static-publishing deployment.

1. Seed the baseline database _(optional)_. This creates an administrator account (`admin` / `admin`) and the `full-demo` mission:

   ```bash
   npm run db:start
   .claude/skills/mmgis-deployment/scripts/seed-template-db.sh
   ```

   If this step is skipped, open `http://localhost:8888/configure` after the first start and register an account. The first account becomes the administrator.

1. Start the application:

   ```bash
   npm start
   ```

   `npm start` starts the database container if it is not running, creates the schema and starts the server. In development, the API runs on `PORT` (8888) and the dashboard is served on `PORT+1` (8889) with hot reloading.

1. Open `http://localhost:8888/configure` to build missions. Open `http://localhost:8888` to view them.

To run several deployments concurrently, for example one per git worktree, see the [local deployment guide](.claude/skills/mmgis-deployment/SKILL.md).

### Common commands

| Command | Description |
|---|---|
| `npm run db:start` / `npm run db:stop` | Start or stop the database container |
| `npm run build:themes` | Copy the theme assets and compile the theme CSS |
| `npm run start:no-docker` | Start against a database that is already running |
| `npm run build` then `npm run start:prod` | Create a production build and serve it |
| `npm run test:unit` | Unit tests (Vitest) |
| `npm run test:e2e` | End-to-end tests (Playwright) |
| `npm run typecheck` | TypeScript check |

---

## Documentation

- [Event Bus API](docs/pages/APIs/JavaScript/Main/Event-Bus-API.md): plugin communication
- [Modern tool pattern](src/essence/Tools/MODERN_TOOL_PATTERN.md): plugin development
- [Architecture decision records](docs/adr/): layout, map engines, styling, plugin communication and generated configs
- [Infrastructure](docs/infrastructure/README.md): AWS deployment and the publishing pipeline
- [Vision](vision.md): project direction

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
