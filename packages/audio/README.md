# Audio package

Owns the optional music controller and Solid bindings used by Adea. Audio is
lazy and non-blocking so scene loading does not depend on sound assets.

The Solid bindings target Solid 2 (`solid-js` and `@solidjs/web` 2.0.3), matching
the rest of the Adea UI. Published consumers must run a Solid 2 runtime.
