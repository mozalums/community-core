# Third-party notices

This repository redistributes the following third-party code and data. Each entry names the files it covers and carries the license notice the upstream project requires.

Typefaces a skin ships carry their license beside the font files in that skin's `static/` directory, so the license travels with every build that serves them.

## JavaScript MD5

`src/lib/md5.ts` is a TypeScript port of [JavaScript MD5](https://github.com/blueimp/JavaScript-MD5) (`blueimp-md5`).

```text
MIT License

Copyright © 2011 Sebastian Tschan, https://blueimp.net

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## Heroicons

The inline SVG icons drawn from [Heroicons](https://github.com/tailwindlabs/heroicons) in `src/lib/components/` and `src/routes/` carry its path data. Among them are the admin navigation icons in `src/routes/group/[slug]/admin/+layout.svelte`, the menu icons in `src/lib/components/TopNav.svelte`, and the mini `document-duplicate` and `check` glyphs in `src/lib/components/CopyButton.svelte`.

```text
MIT License

Copyright (c) Tailwind Labs, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Font Awesome Free

`src/lib/site-glyphs.ts` carries the path data of nine Font Awesome Free 7.3.1 icons (`linkedin`, `github`, `gitlab`, `mastodon`, `bluesky`, `instagram`, `x-twitter`, `youtube` and the solid `globe`), copied from the pinned `@fortawesome/fontawesome-free` package. The profile and the profile form draw them beside the name of each site a member links to.

The icons are by Fonticons, Inc. ([fontawesome.com](https://fontawesome.com)) and licensed under [Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/). The path data is unchanged; core draws each glyph in the current text color at its own size. Each file the glyphs came from carries this attribution, which the module keeps in its header:

```text
Font Awesome Free 7.3.1 by @fontawesome - https://fontawesome.com License - https://fontawesome.com/license/free (Icons: CC BY 4.0, Fonts: SIL OFL 1.1, Code: MIT License) Copyright 2026 Fonticons, Inc.
```

The package's code is under the MIT License:

```text
MIT License

Copyright 2026 Fonticons, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in the
Software without restriction, including without limitation the rights to use, copy,
modify, merge, publish, distribute, sublicense, and/or sell copies of the Software,
and to permit persons to whom the Software is furnished to do so, subject to the
following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

From the package's license, on brand icons:

```text
All brand icons are trademarks of their respective owners. The use of these
trademarks does not indicate endorsement of the trademark holder by Font
Awesome, nor vice versa. **Please do not use brand logos for any purpose except
to represent the company, product, or service to which they refer.**
```

## social-links

`src/lib/links.ts` reads and builds profile addresses with [social-links](https://github.com/gkucmierz/social-links) 1.16.0, pinned in `package.json` and bundled into the server and the browser build.

```text
MIT License

Copyright (c) 2020 Grzegorz Kućmierz

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## GeoNames

`src/lib/server/geo/places.tsv.gz` is a trimmed copy of the [GeoNames](https://www.geonames.org/) gazetteer, and `src/lib/server/geo/places.fixture.tsv` holds 38 of its rows for the tests. The copy covers every place in the `cities500` dump (each place of 500 people or more), with each place's GeoNames id, name, ASCII name, Latin-script alternate names, country code, latitude, longitude and population, the alternate names from `alternateNamesV2.zip`, and the country and first-level region names from `countryInfo.txt` and `admin1CodesASCII.txt`, as downloaded from [download.geonames.org/export/dump](https://download.geonames.org/export/dump/) on the date the file's first line names. `pnpm geo:snapshot` writes it; nothing else is changed.

The data is by GeoNames ([geonames.org](https://www.geonames.org/)) and licensed under [Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/). The profile form's place picker credits it with a "Places: GeoNames" link beside the field.
