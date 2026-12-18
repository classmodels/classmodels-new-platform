-- Verplaats actieve try-out-editie: 27 maart 2027 → 13 februari 2027 (Stadsfeestzaal Aarschot).
-- Bestaande inschrijvingen blijven behouden via editionSlug-rename.

UPDATE `TryoutModeshowRegistration`
SET `editionSlug` = 'tryout-2027-02-13'
WHERE `editionSlug` = 'tryout-2027-03-27';

UPDATE `TryoutCoupon`
SET `editionSlug` = 'tryout-2027-02-13'
WHERE `editionSlug` = 'tryout-2027-03-27';

-- Ticket-events met dezelfde showdatum meenemen (indien aanwezig).
UPDATE `ModeshowEvent`
SET `eventDate` = '2027-02-13'
WHERE `eventDate` = '2027-03-27';
