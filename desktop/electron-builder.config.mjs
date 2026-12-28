// How the installers are made. They are signed when the credentials are in the environment (see "Signing" in
// README.md) and unsigned without them; half a set of credentials fails the build rather than ship unsigned.
const env = process.env;
const SIGNING = {
  mac: ["CSC_LINK", "CSC_KEY_PASSWORD", "APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"],
  azure: ["AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET", "AZURE_SIGN_ENDPOINT", "AZURE_SIGN_ACCOUNT", "AZURE_SIGN_PROFILE", "WIN_PUBLISHER_NAME"],
  certificate: ["WIN_CSC_LINK", "WIN_CSC_KEY_PASSWORD", "WIN_PUBLISHER_NAME"],
};
// GitHub gives a secret that is not set as an empty text, which electron-builder would take for one that is.
for (const name of Object.values(SIGNING).flat()) if (!env[name]?.trim()) delete env[name];

const has = (set) => {
  const missing = SIGNING[set].filter((name) => !env[name]);
  // The publisher's name alone chooses no way of signing.
  if (!SIGNING[set].some((name) => env[name] && name !== "WIN_PUBLISHER_NAME")) return false;
  if (missing.length) throw new Error(`Signing (${set}) also needs ${missing.join(", ")}`);
  return true;
};
export const signed = { darwin: () => has("mac"), win32: () => has("azure") || has("certificate"), linux: () => false }[process.platform]?.() ?? false;

const windows = () => {
  if (process.platform !== "win32" || !signed) return {};
  // Once signed, an installed app takes only updates signed by this name.
  const publisherName = env.WIN_PUBLISHER_NAME;
  if (!env.AZURE_SIGN_ENDPOINT) return { signtoolOptions: { publisherName } };
  return { azureSignOptions: { publisherName, endpoint: env.AZURE_SIGN_ENDPOINT, codeSigningAccountName: env.AZURE_SIGN_ACCOUNT, certificateProfileName: env.AZURE_SIGN_PROFILE } };
};

export default {
  appId: "com.github.hashgesh.mandrill",
  productName: "Mandrill",
  directories: { app: "app", output: "release", buildResources: "assets" },
  files: ["**/*"],
  // One file rather than thousands: quick to install, replace and remove, with a virus scanner looking on. The CLI runs from in it.
  asar: true,
  icon: "assets/icon.png",
  artifactName: "Mandrill-${version}-${os}-${arch}.${ext}",
  forceCodeSigning: signed,
  // Where an installed app looks for its updates. The release itself is made by .github/workflows/desktop.yml.
  publish: { provider: "github", owner: "hashgesh", repo: "mandrill" },
  mac: {
    target: ["dmg", "zip"], // updates are taken from the zip
    category: "public.app-category.developer-tools",
    // "-" signs without a certificate: Apple silicon runs nothing unsigned.
    ...(signed ? { hardenedRuntime: true, notarize: true } : { identity: "-", hardenedRuntime: false, notarize: false }),
  },
  win: { target: ["nsis"], ...windows() },
  // Named for what it is, so that it is not taken for the app. The steps of its own are in assets/installer.nsh.
  nsis: { artifactName: "Mandrill-Setup-${version}-${os}-${arch}.${ext}", include: "assets/installer.nsh", deleteAppDataOnUninstall: true },
  linux: { target: ["AppImage"], category: "Development" },
};
