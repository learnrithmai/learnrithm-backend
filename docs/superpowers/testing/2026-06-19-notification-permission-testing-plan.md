# Notification Permission System Testing Plan

**Date:** 2026-06-19
**Status:** Ready for Manual Testing
**Components:** NotificationPermissionWrapper, FirstActionTracker, notificationPermissionManager

## Testing Environment

- **iOS Simulator** (iOS 15+)
- **Android Emulator** (API 28+)
- **Physical iOS Device** (recommended)
- **Physical Android Device** (recommended)

## Test Scenarios

### 1. End-to-End Flow: Quiz Completion

**Preconditions:**
- Fresh app install (no existing AsyncStorage data)
- User registered and logged in

**Steps:**
1. Clear app data: `AsyncStorage.clear()`
2. Launch app and login
3. Navigate to quiz creation
4. Create and complete first quiz
5. Navigate to dashboard or different screen
6. **Expected Result:** Permission modal shows with contextual message "Quiz Complete! 🎉"
7. Tap "Allow Notifications"
8. **Expected Result:** Token registered successfully, modal never shows again

**Success Criteria:**
- ✅ Modal shows after first quiz completion
- ✅ Contextual message displays correctly
- ✅ Permission grant registers Expo token
- ✅ Modal doesn't show again after granting

---

### 2. Dismissal Flow

**Preconditions:**
- Fresh app install
- User logged in

**Steps:**
1. Complete first quiz
2. When modal shows, tap "Not Now"
3. Navigate away and back
4. **Expected Result:** Modal doesn't show again immediately
5. Wait 3 days (or modify AsyncStorage timestamp)
6. **Expected Result:** Modal shows again after 3-day cooldown

**Success Criteria:**
- ✅ Modal dismisses gracefully
- ✅ 3-day cooldown period enforced
- ✅ Re-prompt occurs after cooldown

---

### 3. Multi-User Scenario

**Preconditions:**
- Two user accounts (userA@example.com, userB@example.com)

**Steps:**
1. Login as User A
2. Complete first quiz
3. Verify permission modal shows
4. Logout
5. Login as User B
6. **Expected Result:** No modal shows immediately for User B
7. User B completes first quiz
8. **Expected Result:** Modal shows for User B

**Success Criteria:**
- ✅ Logout clears first action flags
- ✅ User B starts with clean state
- ✅ Each user's triggers are independent

---

### 4. Platform-Specific Timing

**iOS Testing:**
1. Complete first quiz
2. Navigate to dashboard
3. **Expected Result:** Modal shows immediately (no perceptible delay)

**Android Testing:**
1. Complete first quiz
2. Navigate to dashboard
3. **Expected Result:** Modal shows with subtle 500ms delay

**Success Criteria:**
- ✅ iOS: Immediate display
- ✅ Android: Smooth 500ms delay

---

### 5. Course Enrollment Flow

**Preconditions:**
- Fresh app install
- User logged in

**Steps:**
1. Navigate to course creation
2. Create first course
3. Navigate to dashboard
4. **Expected Result:** Modal shows with message "Let's Learn! 📚"
5. Tap "Allow Notifications"
6. **Expected Result:** Token registered successfully

**Success Criteria:**
- ✅ Modal triggers on course creation
- ✅ Contextual "Let's Learn!" message displays
- ✅ Course-specific benefits shown

---

### 6. Error Conditions

**Test 6a: AsyncStorage Failure**
1. Mock AsyncStorage to throw errors
2. Complete quiz
3. **Expected Result:** App doesn't crash, error logged gracefully

**Test 6b: Rapid Navigation**
1. Complete quiz
2. Immediately navigate away before modal shows
3. **Expected Result:** No crash, modal shows on next screen

**Test 6c: Race Condition - Logout Before Modal**
1. Complete quiz
2. Immediately logout before modal displays
3. **Expected Result:** No crash, no modal after logout

**Success Criteria:**
- ✅ Graceful error handling
- ✅ No app crashes
- ✅ Proper console logging

---

### 7. Idempotent Behavior

**Preconditions:**
- First action already completed

**Steps:**
1. Complete first quiz (already done previously)
2. MarkFirstActionCompleted should check existing flag
3. **Expected Result:** No overwrite, original action preserved
4. Navigate and trigger modal multiple times
5. **Expected Result:** Modal shows once, respects existing timing logic

**Success Criteria:**
- ✅ First action not overwritten
- ✅ Original action type and ID preserved
- ✅ Modal respects existing timing

---

### 8. Contextual Messaging Validation

**Quiz Completion:**
- Title: "Quiz Complete! 🎉"
- Subtitle mentions "quiz results"
- Benefits: quiz results, new quizzes, streak reminders

**Course Enrollment:**
- Title: "Let's Learn! 📚"
- Subtitle mentions "course progress"
- Benefits: progress updates, lesson completion, learning reminders

**Success Criteria:**
- ✅ Correct message per action type
- ✅ Appropriate benefits listed
- ✅ Emoji displays correctly

---

## Verification Checklist

### AsyncStorage Verification

**To inspect AsyncStorage during testing:**
```javascript
// In React Native debugger or console
await AsyncStorage.getItem('@notification_permissions');
// Should show: {"firstActionCompleted":true,"firstActionType":"quiz",...}
```

**After logout:**
```javascript
await AsyncStorage.getItem('@notification_permissions');
// Should show: {"firstActionCompleted":false,...}
```

### Console Logging

**Expected logs during flow:**
```
[FirstActionTracker] ✅ First action marked: quiz (quiz-123)
[NotificationWrapper] Showing permission modal after first action
[PermissionManager] Permission granted
```

### Token Registration

**After granting permissions:**
```javascript
await AsyncStorage.getItem('expoToken');
// Should show: valid Expo push token string
```

---

## Performance Benchmarks

- **Modal display time:** <1 second on iOS, <1.5 seconds on Android
- **Flag setting:** <100ms
- **Token registration:** <2 seconds
- **Logout cleanup:** <500ms

---

## Known Limitations

1. **Jest Testing:** Component tests need Jest JSX transformer configuration (Task 7)
2. **Platform Testing:** Requires physical devices for accurate timing verification
3. **Time-based tests:** 3-day/7-day cooldowns require AsyncStorage timestamp manipulation

---

## Sign-off Criteria

All test scenarios must pass:
- [ ] Scenario 1: End-to-End Quiz Flow
- [ ] Scenario 2: Dismissal Flow
- [ ] Scenario 3: Multi-User Scenario
- [ ] Scenario 4: Platform-Specific Timing
- [ ] Scenario 5: Course Enrollment Flow
- [ ] Scenario 6: Error Conditions (all sub-tests)
- [ ] Scenario 7: Idempotent Behavior
- [ ] Scenario 8: Contextual Messaging

**Ready for Production:** All scenarios passing ✅
