-- Migration number: 0025 	 2026-11-29T21:38:00.000Z

UPDATE teams SET logo_url = '/logos/cants.svg'      WHERE id = 2;
UPDATE teams SET logo_url = '/logos/olimpacos.svg' WHERE id = 5;
UPDATE teams SET logo_url = '/logos/proballers.svg' WHERE id = 6;
