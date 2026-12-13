# pi-to-go security

How access to pi-to-go is protected. Local network only. Nothing is published to
the internet, and no third party is involved in the connection.

## Threat model

Everyone on the network is untrusted. That includes guests, phones, laptops, and
smart devices. The hub itself has no authentication of any kind today: any device
that can reach the port can drive the harness.

The goal is that only devices holding a certificate issued for them can reach the
hub, and that the connection is encrypted.

## Decisions

- **Mutual TLS.** The server proves itself to the client, and the client proves
  itself to the server, with certificates from one private authority.
- **One private authority**, created once, whose private key lives on the laptop
  and never on an always-on machine.
- **Caddy on the Proxmox host** terminates TLS and requires a client certificate.
  It is the only way in.
- **CoreDNS on the Proxmox host** resolves the names under `home.arpa`.
- **The hub keeps speaking plain HTTP**, reachable only from Caddy's address.
- **No tokens.** Certificates are the authentication.
- **No revocation machinery.** A device that should lose access is re-enrolled
  after its certificate is discarded, and a shared authority is acceptable
  because devices are few.
- **No internet exposure.** No public domain, no public certificate, no tunnel
  service.

## Certificate lifetimes

- Root authority: ten years. Renewing a device must never require rebuilding the
  authority.
- Leaf certificates, server and client: three years.

## Components

```text
laptop
  private authority key        never leaves this machine
  enrollment ceremony           signs one request, then exits
  hub                          plain HTTP, Caddy's address only

proxmox host
  CoreDNS                      home.arpa records, one A record today
  Caddy                        TLS termination, client certificate required,
                               reverse proxy to the laptop's hub

phone
  Android app                  enrollment screen, then the page

laptop browsers
  identity in the macOS keychain, same rule as the phone
```

## Enrollment

1. On the laptop, run the enrollment command. It prints a QR code containing a
   local address and a single-use token, then waits for one request.
2. In the app, scan the code. The app generates a key inside the Android keystore,
   builds a certificate request, and posts it with the token.
3. The command signs the request, returns the certificate, prints the result, and
   exits. The token is spent and the listener is gone.

The private key never leaves the device. Only the request and the certificate
cross the network, and both are public values.

## The Android application

The application exists for security only. It is not a product surface.

- Screen one, when no valid certificate is present: enrollment.
- Screen two, otherwise: a single WebView pointed at one URL.
- It trusts only the private authority, for that one host, and refuses cleartext.
- It presents the client certificate when Caddy asks for one.
- Navigation is restricted to that host. No JavaScript bridge, no injected
  scripts, no file access. Internet permission only.
- Every interface change, every fix, every feature arrives from the extension
  through the page. The application is rebuilt only if the authority or the URL
  changes.

## Firewall

- On the laptop: accept the hub's port only from Caddy's address. This closes the
  bypass where the laptop itself could reach the hub directly.
- On the Proxmox host: accept 443 only from the local network. Optional hardening,
  since nothing is forwarded from the router.

## Verification

Every check is a negative test first.

- A client with no certificate is refused during the handshake.
- A client with a certificate from a different authority is refused.
- A request to the hub over plain HTTP, from any address other than Caddy, is
  refused.
- The application with an expired certificate shows enrollment, not the page.
- The application refuses to navigate to any other host.
- The page behaves exactly as it does today once a certificate is accepted.

## Rejected, with the reason

- **A bearer token.** Weaker than a certificate, and it has to be pasted or
  stored somewhere.
- **WireGuard between phone and laptop.** Would work, but needs a second
  application and a second toggle for the same encryption.
- **A public certificate.** Requires internet exposure, which was ruled out.
- **A private authority in a mobile browser.** DuckDuckGo renders with the system
  WebView component, which ignores user-installed authorities. Only Chrome reads
  them, and depending on a specific browser is not acceptable.
- **Revocation lists.** Not worth the machinery for a handful of devices.
- **Notifications.** Wanted eventually, deliberately out of scope now. They would
  require a foreground service and a permanent notification.

## Residual risks accepted

- Anyone who can use the laptop while it is unlocked can use the identity stored
  in its keychain.
- On Android the key is held in the hardware keystore and cannot be extracted, so
  the equivalent risk is a compromised, unlocked phone.
- The authority private key on the laptop is the single most valuable object in
  this design. If it is lost, every device and the server must be re-enrolled. If
  it is stolen, an attacker can mint identities until it is replaced.

## Open

- The hub's bind address and port, decided when the laptop's network setup is
  reviewed.
