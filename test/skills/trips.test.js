import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSpotifyEmail, resolveDate, cityFromVenue, kindFromSubject } from '../../src/skills/trips/parse.js';

const RECO = `header https://open.spotify.com/concerts
Upcoming events near you
Gradient border https://open.spotify.com/concerts
artist image 1 https://attr.spotify.com/events/v1/webtickets/AAA1?p=1
Gradient border https://open.spotify.com/concerts
DJ Sample
Sat, Nov 15
SAMPLE LOUNGE, Benoni
get tickets ( https://attr.spotify.com/events/v1/webtickets/AAA1?p=1&concert_uri=spotify:concert:AAA1 )
Not interested ( https://open.spotify.com/concert/AAA1?notInterested=1 )
artist image 2 https://attr.spotify.com/events/v1/ticketmaster/BBB2?p=1 | artist image 3 https://attr.spotify.com/events/v1/webtickets/CCC3?p=1
Sat, Jan 10 | Thu, Dec 11
Sample Singer | Sample Quartet
Sample Arena North, Pretoria | Sample Arena, North Square, Pretoria, Pretoria
get tickets ( https://attr.spotify.com/events/v1/ticketmaster/BBB2?p=1 ) | get tickets ( https://attr.spotify.com/events/v1/webtickets/CCC3?p=1 )
Not interested ( https://open.spotify.com/concert/BBB2?notInterested=1 ) | Not interested ( https://open.spotify.com/concert/CCC3?notInterested=1 )
All your
Events,
All together | Live Events https://open.spotify.com/concerts
see upcoming events ( https://open.spotify.com/concerts )`;

test('spotify recommendation layout → three events with resolved years and cities', () => {
  const ev = parseSpotifyEmail({ subject: 'DJ Sample, Sample Singer live: personalised concert recommendations near you', text: RECO, ts: '2025-10-01T12:00:00Z' });
  assert.equal(ev.length, 3);
  const [a, b, c] = ev;
  assert.deepEqual([a.artist, a.date, a.venue, a.city, a.country, a.airport], ['DJ Sample', '2025-11-15', 'SAMPLE LOUNGE, Benoni', 'Benoni', 'ZA', 'JNB']);
  assert.match(a.ticket_url, /webtickets\/AAA1/);
  assert.deepEqual([b.artist, b.date, b.city], ['Sample Singer', '2026-01-10', 'Pretoria']);
  assert.match(b.ticket_url, /ticketmaster\/BBB2/);
  assert.deepEqual([c.artist, c.date, c.city], ['Sample Quartet', '2025-12-11', 'Pretoria']);
});

test('grab-your-tickets layout and subject-only fallback', () => {
  const g = parseSpotifyEmail({ subject: '🎫 Sample Act in Pretoria. 🎫', text: 'Few tickets left! header get tickets artist image 1 Grab your tickets to Sample Act at Sample Arena on Sat, Mar 1 now. The clock is ticking!', ts: '2025-01-01T12:00:00Z' });
  assert.equal(g.length, 1); assert.deepEqual([g[0].artist, g[0].date, g[0].city], ['Sample Act', '2025-03-01', 'Pretoria']);
  const f = parseSpotifyEmail({ subject: '🎫 Sample Live: Your Fave Just Announced a Show!', text: "You're one of Sample's top fans. Sample\nFri, Mar 14\nThe Sample Pavilion, Cape Town\nGET THE DETAILS", ts: '2025-01-01T12:00:00Z' });
  assert.equal(f.length, 1); assert.deepEqual([f[0].artist, f[0].date, f[0].city, f[0].airport], ['Sample', '2025-03-14', 'Cape Town', 'CPT']);
  assert.equal(kindFromSubject('🎫 Get your hands on Sample Act tickets. 🎫'), 'ticket_push');
  assert.equal(kindFromSubject('Sample Singer, Sample Quartet live: personalized concert recommendations near you'), 'recommendation');
});

test('date and city helpers', () => {
  assert.equal(resolveDate('Sat, Jan 10', '2025-10-01T00:00:00Z'), '2026-01-10');
  assert.equal(resolveDate('Sat, Nov 15', '2025-10-01T00:00:00Z'), '2025-11-15');
  assert.equal(resolveDate('Wed, Oct 15, 2025', '2025-10-01T00:00:00Z'), '2025-10-15');
  assert.deepEqual(cityFromVenue('FNB Stadium, Soccer City Ave, Nasrec, Johannesburg'), { city: 'Johannesburg', country: 'ZA', airport: 'JNB' });
  assert.deepEqual(cityFromVenue('Some Hall, Lusaka'), { city: 'Lusaka', country: 'ZM', airport: 'LUN' });
  assert.equal(cityFromVenue('Mystery Venue, Nowhere').airport, null);
});
