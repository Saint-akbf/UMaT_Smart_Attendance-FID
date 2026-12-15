# Phone check-in: QR + location + phone lock + face

## What each student's phone must pass
1. **QR code** on the classroom screen (signed, changes every 20 s).
2. **Location** inside the area the lecturer set (default 60 m).
3. **Phone lock**: a passkey kept in the phone's secure chip, released only by the phone's own **Face ID (TrueDepth on iPhone), fingerprint or screen lock**. This is the only way a web app can use the phone's depth/biometric hardware. The app never sees the biometric, only a signed yes.
4. **Face match** on the server with an ArcFace model (512 numbers per face), on three live frames.
5. **Live-face AI check** (MiniFASNet): rejects most screens and printed photos.
6. **Random head/mouth instructions**, each frame must arrive within seconds and be a new picture.
7. **Lookalike guard**: the claimed student's face must beat every other enrolled face by a clear margin, or the lecturer is asked to check in person.

## Setting up a student
1. Student opens **Phone check-in**, enters password, taps **Lock this phone** (Face ID / fingerprint), agrees to the notice and takes three photos.
2. Lecturer opens **Face approvals**, compares the photo with the student or ID card and approves.
A lookalike warning (shown next to a student) means another enrolled student matches closely: check both in person.

## When something fails (SMS)
| Event | SMS to student |
|---|---|
| Second failed check, or the face system errors | 6-digit backup code |
| Student presses "Send me a backup SMS code" (after a genuine QR scan) | 6-digit backup code |
| Class check-in closes and a student who tried is unrecorded | "NOT recorded" notice |
| Keypad PIN locks, phone number changed, face ID approved | notice |

A backup code never marks anyone by itself. The lecturer types it after seeing the student.

## Settings (`.env`)
`FACE_KEY`, `PUBLIC_URL`, `TRUST_PROXY=1` behind a tunnel, `FACE_MIN_SIM` (default 0.40), `SPOOF_MIN` (0.5, `0` = off), `REQUIRE_PASSKEY` (1, `0` = off), `CAMPUS_IP_PREFIXES`, `FACE_WORKERS`.
Keep the **same public address** (for example your ngrok dev domain): passkeys are tied to it and stop working if it changes.

## Honest limits
- Nothing here is "fool-proof". Known gaps: a student who hands over their phone **and** unlocks it **and** looks like them; a deepfake injected through a virtual camera; a very good 3D mask; faked GPS (the board flags identical or too-perfect locations).
- A phone that holds a second person's face or fingerprint can pass step 3 for that person. Step 4 still has to match the enrolled student.
- Passkeys can sync to another device on the same Apple/Google account.
- Accuracy varies with lighting and between people. Test with your own class, then tune `FACE_MIN_SIM` and `SPOOF_MIN`. The live-face check can wrongly reject students in poor light; the SMS code and the lecturer are the safety net.
- Each student costs at least three face checks. Load-test before a big class.
- Phones need **https**. Face data is sensitive personal data (Ghana Data Protection Act, 2012). Get approval, keep a non-face option, delete data when the course ends.
- Models: ArcFace `w600k_mbf` from InsightFace is licensed for **non-commercial research use**, which suits a student project but not a paid product. MiniFASNet models come from the Silent-Face / yakhyo projects. Check each licence before any commercial use.
