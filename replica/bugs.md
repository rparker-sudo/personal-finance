# Bugs found while testing

| Bug | State |
| --- | --- |
| Labels overlapped in the phone flow diagram | fixed |
| Fixed bills paid in full showed the "nearly over" colour | fixed |
| Escape on the category dialog left the unsaved category showing | fixed |
| An empty chart repeated its $1 labels | fixed |
| Calendar was the default on phones, where it has to scroll sideways | fixed: list is the default there |
| The first backup was taken after the upgrade, not before it | fixed: an untouched copy is saved first |
| Below-zero net worth shaded up past its chart and blocked the buttons above it | fixed; charts are now clipped to their own box |
| "Today" uses UTC, so US evenings count as the next day | open, was there before the redesign |
