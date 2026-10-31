# API client

Typed client helpers for Adea backend requests. Keep transport and response
mapping here so UI packages do not depend on a specific HTTP implementation.

`simConfiguration` and `requestSimLaunch` use the same authentication and abort signal as workspace requests. Sim-only cookies are owned by the separately hosted service and never handled by this client.
