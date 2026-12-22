# Narrator fixtures

Synthetic (`"synthetic": true`) replies of the AI binding's text-generation call, built to the
documented response shape (`{ "response": "..." }`). None were recorded: tests never call the
model. `context.summary` names the incident summary the reply was written for (a path into the
contracts window scenario) or carries it inline. `expected` is what `narrate` returns, or the
error it throws.
