# Known limitations

NURITEO Core is the self-hosted edition. Managed cloud, billing, license keys, and phone-home activation are out of scope.

The supported path is desktop Chrome: open a Vite project, install its declared packages, edit, and preview. These are outside that path:

- arbitrary npm packages
- mobile Safari
- Docker in the browser
- direct TCP databases
- native addons
- arbitrary native binaries

Rollback of a published SDK asset set switches the channel pointer. It does not rewrite an installed database. Database changes move forward only.

Files brought in from a computer, as a zip for a new Project or dropped on the Studio file tree, must fit what Studio can open again: 256 files, 1 MiB per file, 8 MiB in total. `node_modules` and `.git` are not imported, and symbolic links, encrypted zips, and ZIP64 archives are refused. A Project zip download holds the files the browser workspace holds, within the same limits.
