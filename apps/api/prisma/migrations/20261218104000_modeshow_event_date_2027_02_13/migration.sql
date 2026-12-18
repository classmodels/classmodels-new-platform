-- Modeshow-ticketevent: 27 maart 2027 → 13 februari 2027 (ook als eerdere migratie niet liep).

UPDATE `ModeshowEvent`
SET `eventDate` = '2027-02-13'
WHERE `slug` = 'modeshow'
   OR DATE(`eventDate`) = '2027-03-27';
