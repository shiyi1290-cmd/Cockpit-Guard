'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// These checks live outside the candidate tree, so a merge cannot edit its own gates.
function checkContracts(root) {
  const ui = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  const settings = fs.readFileSync(path.join(root, 'src/pages/SettingsGeneralPanel.tsx'), 'utf8');
  assert.match(settings, /value=\{!props\.isWindows && autoInstall \? 'true' : 'false'\}/);
  assert.match(settings, /disabled=\{props\.isWindows \|\| !autoInstallLoaded\}/);
  const routes = fs.readFileSync(path.join(root, 'src-tauri/src/modules/codex_local_access_native_routes.rs'), 'utf8');
  assert.match(routes, /if service_account_paused\(&collection, &entry.account\)\s*\{\s*return None;/);
  const select = routes.indexOf('async fn native_select_route_once');
  const check = routes.indexOf('recheck_service_member(host, caller, &route.account_id).await?;', select);
  const publish = routes.indexOf('Ok((route, Box::pin(async move', select);
  const rotate = routes.indexOf('native_commit_routing_cursor(', select);
  assert.ok(select >= 0 && select < check && check < publish && publish < rotate,
    'Revalidate membership before deferring rotation to the accepted route');
  assert.match(ui, /isWindowsPlatform\(\) \? checkOverlay\(await getVersion\(\)\) : runUpdaterCheck\(runtime\)/);
  assert.match(ui, /const autoInstall = !isWindowsPlatform\(\) &&/);
  assert.match(ui, /const canInstallUpdateInApp = !isWindowsPlatform\(\) &&/);
  assert.match(ui, /if \(config\.external_network_enabled === false\) \{[^}]*return;/);
  assert.match(ui, /async \(\) => runPromptCheck\(\)/);
  assert.match(ui, /async \(\) => runPromptCheck\(runtimeInfo\)/);
  assert.match(ui, /if \(isWindowsPlatform\(\)\) \{\s*const page = overlayPage\(expectedVersion\);/);
}

if (require.main === module) {
  checkContracts(process.argv[2] || 'app');
  console.log('Guard route and portable updater contracts OK');
}
module.exports = { checkContracts };
