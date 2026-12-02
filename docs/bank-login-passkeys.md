# Bank login with password managers and passkeys

EasyMoney opens Google Chrome for sign-in, MFA, and passkey approval. After
approval, the connector resumes its downloads.

## 1Password

On **Import**, open **1Password for bank sign-in**, then click **Open 1Password
setup**. In that Chrome window:

1. Install the official 1Password extension and connect it to your desktop app.
2. Open **Extensions → Manage Extensions → 1Password → Details** and turn on
   **Allow in Incognito**.
3. Close the setup window and enable **Use this browser for bank sign-ins** in
   EasyMoney.

EasyMoney uses the same dedicated Chrome profile for extensions across interactive
sign-ins. Each connection gets its own private window and its own saved session,
including separate connections to the same bank. Interactive runs take turns using
the shared profile. You can switch back to per-connection browsers with the same
setting.

## Apple Passwords

Chrome supports iCloud Keychain passkeys on macOS 13.5 and later. When the bank
requests a passkey, approve the native macOS prompt. Chrome may first request
permission to use iCloud Keychain. This does not require a 1Password extension.

The native flow has not yet been verified through an EasyMoney bank connection.
Do not infer it works from the WebAuthn API existing or from a virtual-authenticator
test. Native availability and successful bank authentication are separate checks.

## Session behavior

An existing bank session can be reused headlessly from its connection profile.
When a new passkey or biometric approval is required, the run uses its existing
interactive authentication path. The bank may ask you to sign in again the first
time you use the shared browser.

## References

- [1Password passkey support](https://support.1password.com/save-use-passkeys/)
- [Chrome and iCloud Keychain](https://developer.chrome.com/blog/passkeys-on-icloud-keychain/)
- [Chrome extension settings](https://support.google.com/chrome/answer/2664769)
