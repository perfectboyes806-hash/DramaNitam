/**
 * Adversarial Security Rules Verification Spec ("Dirty Dozen" Payloads)
 * Designed for @firebase/rules-unit-testing against firestore.rules.
 */
import { assertFails, assertSucceeds, initializeTestEnvironment, RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, collection, serverTimestamp, query, where } from 'firebase/firestore';
import fs from 'fs';

let testEnv: RulesTestEnvironment;

export async function runSecurityRulesSuite() {
  testEnv = await initializeTestEnvironment({
    projectId: 'dramatam-security-test',
    firestore: {
      rules: fs.readFileSync('firestore.rules', 'utf8'),
    },
  });

  const adminCtx = testEnv.authenticatedContext('admin_uid', {
    email: 'perfectboyes806@gmail.com',
    email_verified: true,
  });
  const spoofedAdminCtx = testEnv.authenticatedContext('spoof_uid', {
    email: 'perfectboyes806@gmail.com',
    email_verified: false,
  });
  const userACtx = testEnv.authenticatedContext('user_a', {
    email: 'usera@example.com',
    email_verified: true,
  });
  const userBCtx = testEnv.authenticatedContext('user_b', {
    email: 'userb@example.com',
    email_verified: true,
  });

  // 1. Shadow Field Injection on User Create -> FAILS
  await assertFails(
    setDoc(doc(userACtx.firestore(), 'users/user_a'), {
      uid: 'user_a',
      name: 'User A',
      email: 'usera@example.com',
      coins: 50,
      membership: 'free',
      createdAt: serverTimestamp(),
      isAdmin: true,
    })
  );

  // 2. Email Spoofing Attack for Admin -> FAILS
  await assertFails(
    setDoc(doc(spoofedAdminCtx.firestore(), 'dramas/d_spoof'), {
      id: 'd_spoof',
      title: 'Spoof Drama',
      description: 'Unauthorized',
      genre: 'Action',
      category: 'Action',
      posterUrl: 'https://example.com/p.jpg',
      views: 0,
      isHot: false,
      createdAt: serverTimestamp(),
    })
  );

  // Valid User A creation -> SUCCEEDS
  await assertSucceeds(
    setDoc(doc(userACtx.firestore(), 'users/user_a'), {
      uid: 'user_a',
      name: 'User A',
      email: 'usera@example.com',
      coins: 50,
      membership: 'free',
      createdAt: serverTimestamp(),
    })
  );

  // 3. Cross-User PII Read -> FAILS
  await assertFails(getDoc(doc(userBCtx.firestore(), 'users/user_a')));

  // 4. Blanket User List Scrape -> FAILS
  await assertFails(getDocs(collection(userACtx.firestore(), 'users')));

  // 5. Identity Spoofing in MyList -> FAILS
  await assertFails(
    setDoc(doc(userACtx.firestore(), 'myList/user_b_d1'), {
      userId: 'user_b',
      dramaId: 'd1',
      createdAt: serverTimestamp(),
    })
  );

  // 6. Unscoped WatchHistory List Query -> FAILS
  await assertFails(getDocs(collection(userACtx.firestore(), 'watchHistory')));

  // Scoped WatchHistory List Query -> SUCCEEDS
  await assertSucceeds(
    getDocs(query(collection(userACtx.firestore(), 'watchHistory'), where('userId', '==', 'user_a')))
  );

  // 7. Orphan Episode Creation -> FAILS
  await assertFails(
    setDoc(doc(adminCtx.firestore(), 'episodes/ep_orphan'), {
      id: 'ep_orphan',
      dramaId: 'nonexistent_drama',
      episodeNumber: 1,
      episodeTitle: 'Orphan',
      videoUrl: 'https://example.com/v.mp4',
      isFree: true,
      createdAt: serverTimestamp(),
    })
  );

  // 8. ID Poisoning Attack -> FAILS
  await assertFails(
    setDoc(doc(adminCtx.firestore(), `dramas/${'x'.repeat(200)}`), {
      id: 'x'.repeat(200),
      title: 'Too Long ID',
      description: 'Desc',
      genre: 'Romance',
      category: 'Romance',
      posterUrl: 'https://example.com/p.jpg',
      views: 0,
      isHot: false,
      createdAt: serverTimestamp(),
    })
  );

  // 9. Client Timestamp Forgery -> FAILS
  await assertFails(
    setDoc(doc(userACtx.firestore(), 'myList/user_a_d1'), {
      userId: 'user_a',
      dramaId: 'd1',
      createdAt: new Date(0),
    })
  );

  // 10. Immutable Field Tampering on User Update -> FAILS
  await assertFails(
    updateDoc(doc(userACtx.firestore(), 'users/user_a'), {
      uid: 'user_b',
    })
  );

  // 11. Non-Admin Drama Mutation -> FAILS
  await assertFails(
    deleteDoc(doc(userACtx.firestore(), 'dramas/d1'))
  );

  // 12. Value Poisoning on Drama Title -> FAILS
  await assertFails(
    setDoc(doc(adminCtx.firestore(), 'dramas/d_poison'), {
      id: 'd_poison',
      title: 'A'.repeat(250),
      description: 'Valid description',
      genre: 'Action',
      category: 'Action',
      posterUrl: 'https://example.com/p.jpg',
      views: -5,
      isHot: false,
      createdAt: serverTimestamp(),
    })
  );

  // 13. Non-Admin Arbitrary Views Inflation -> FAILS
  await assertFails(
    updateDoc(doc(userACtx.firestore(), 'dramas/d1'), {
      views: 999999,
    })
  );

  // 14. Unauthorized Categories Array Injection -> FAILS
  await assertFails(
    setDoc(doc(adminCtx.firestore(), 'dramas/d_bad_cats'), {
      id: 'd_bad_cats',
      title: 'Bad Categories',
      description: 'Valid description',
      genre: 'Action',
      category: 'Action',
      categories: ['InvalidCategory'],
      posterUrl: 'https://example.com/p.jpg',
      views: 0,
      isHot: false,
      createdAt: serverTimestamp(),
    })
  );

  // 15. Out-of-Bounds Episode Season Number -> FAILS
  await assertFails(
    setDoc(doc(adminCtx.firestore(), 'episodes/ep_bad_season'), {
      id: 'ep_bad_season',
      dramaId: 'd1',
      seasonNumber: 999,
      episodeNumber: 1,
      episodeTitle: 'Bad Season',
      videoUrl: 'https://example.com/v.mp4',
      isFree: true,
      createdAt: serverTimestamp(),
    })
  );

  // 16. Admin Creating Drama Without Optional Title -> SUCCEEDS
  await assertSucceeds(
    setDoc(doc(adminCtx.firestore(), 'dramas/d_optional_title'), {
      id: 'd_optional_title',
      title: '',
      description: 'Valid description',
      genre: 'Action',
      category: 'K-Drama',
      posterUrl: 'https://example.com/p.jpg',
      views: 0,
      isHot: false,
      createdAt: serverTimestamp(),
    })
  );

  // 17. Invalid seasonLinks Type -> FAILS
  await assertFails(
    updateDoc(doc(adminCtx.firestore(), 'dramas/d_optional_title'), {
      seasonLinks: 'invalid',
    })
  );

  // 18. Non-Admin Banner Ad Write -> FAILS
  await assertFails(
    setDoc(doc(userACtx.firestore(), 'adSlots/home_top'), {
      id: 'home_top',
      enabled: true,
      code: '<script>alert(1)</script>',
      height: 90,
      updatedAt: serverTimestamp(),
    })
  );

  // 19. Invalid Ad Slot ID -> FAILS
  await assertFails(
    setDoc(doc(adminCtx.firestore(), 'adSlots/unknown_slot'), {
      id: 'unknown_slot',
      enabled: true,
      code: '<div>Ad</div>',
      height: 90,
      updatedAt: serverTimestamp(),
    })
  );

  // 20. Admin Valid Banner Ad Slot Write & Public Read -> SUCCEEDS
  await assertSucceeds(
    setDoc(doc(adminCtx.firestore(), 'adSlots/player_top'), {
      id: 'player_top',
      enabled: true,
      code: '<div class="banner">Ad</div>',
      height: 90,
      updatedAt: serverTimestamp(),
    })
  );
  await assertSucceeds(getDoc(doc(userACtx.firestore(), 'adSlots/player_top')));

  // 21. Admin Valid Global Website Ad Slot Write & Non-Admin Reject -> VERIFIED
  await assertSucceeds(
    setDoc(doc(adminCtx.firestore(), 'adSlots/site_global'), {
      id: 'site_global',
      enabled: true,
      code: '<script src="https://example.com/site-ads.js"></script>',
      height: 90,
      updatedAt: serverTimestamp(),
    })
  );
  await assertFails(
    setDoc(doc(userACtx.firestore(), 'adSlots/site_global'), {
      id: 'site_global',
      enabled: true,
      code: '<script>bad()</script>',
      height: 90,
      updatedAt: serverTimestamp(),
    })
  );

  await testEnv.cleanup();
}
