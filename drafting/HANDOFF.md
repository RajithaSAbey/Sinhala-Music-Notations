# Handoff: notation drafting

Where this work stands, so it can be picked up cold.

## What exists
- `typeset.py`: the first sheet's rows are written inside it (chords, English-letter notes, Sinhala-letter notes, `_` bar under a note, `( )` bracket under notes). It builds `*.html` and `*.rows.json`.
- `render_pdf.cjs`: prints the HTML to PDF (Chromium). It is `.cjs` because the repository's `package.json` is `"type": "module"`.
- `make_check_page.py`: cuts the bars out of the picture and writes `check/data.json` (and `check/crops/`) for the public page `/check/`.
- `song1.rows.json`: the current transcription of sheet 1 (output of `typeset.py`).

## Picture
The original picture is not in the repository. A copy sits inside the draft PDF (last page, 1080x1566): `pdfimages -all Notation-typeset-draft.pdf p`, then use the larger JPEG as `NOTATION_IMAGE`. `make_check_page.py` crops with fixed pixel boxes that fit that exact size.

## Applying corrections from the check page
1. Read them: `GET <worker>/fixes?sheet=song1` with the admin read token (Worker `/fixes`, needs the Origin header of the site).
2. Compare each correction with the bar's crop in `check/crops/<id>.jpg`. Apply only what the crop confirms. When two people disagree, the crop decides.
3. Edit the row in `typeset.py`, then rebuild: `typeset.py` -> `render_pdf.cjs` -> copy the new `*.rows.json` over `song1.rows.json` -> `make_check_page.py check` -> `git checkout -- check/crops` (the crops do not change, only the text does).
4. The live check page reads `check/data.json` on `main`: copy that one file to `main` to update it. `drafting/` stays on this branch.

## Done
- Round 1 (two people, 5 bars): R1.B1, R1.B2, R1.B3, R1.B4, R4.B1 corrected. Both people agreed on R1.B2; the rest came from one person and matched the crops. Another person marked R1.B1 "ok", but the crop shows the first person was right.

## Not done
- Arcs above notes (slurs written over the notes, as opposed to under them).
- Only sheet 1 exists. More sheets need their own `*.rows.json` and `SHEET` name.
- Sinhala-only notes are still marked as guesses (orange) until someone confirms them on the check page.

## Marks (confirmed by the owner from a printed page in the library)
- Flat (komal) = a line under the letter. Written `_` after the note: `රි_ ග_ ධ_ නි_`.
- Sharp Ma (tivra) = a small tick above the ම. Written `'` after the note: `ම'`.
- Lower octave = a dot under the note. Written `.`.  Higher octave = a dot above. Written `^`.
- `+` is copied as written; its meaning is not confirmed yet.
- A bracket `( )` is the arc under a beat group; `-` / `—` is a held beat.

## Standing rule: the 12 notes
Whenever notes are suggested, give all 12 Hindustani notes in Sinhala letters, flat and sharp ones included, never only the 7 pure ones:

| # | Hindustani | Sinhala | Mark |
|---|---|---|---|
| 1 | Sa | ස | pure |
| 2 | komal Re | රි (line under) | flat |
| 3 | Re | රි | pure |
| 4 | komal Ga | ග (line under) | flat |
| 5 | Ga | ග | pure |
| 6 | Ma | ම | pure |
| 7 | tivra Ma | ම (tick above) | sharp |
| 8 | Pa | ප | pure |
| 9 | komal Dha | ධ (line under) | flat |
| 10 | Dha | ධ | pure |
| 11 | komal Ni | නි (line under) | flat |
| 12 | Ni | නි | pure |

The check page and `typeset.py` draw all of these marks. The ♭ and ♯ symbols are not used.

## Open questions for the owner
- Does a small `m` written under a note in the handwritten sheet mean the sharp Ma?
- What does the `+` after a note mean?
