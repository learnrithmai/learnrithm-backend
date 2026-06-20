# Quiz Flow Integration Testing Plan

**Date:** 2026-06-19
**Status:** Ready for Manual Testing
**Components:** Quiz result screen, FirstActionTracker, analytics integration, permission modal
**Related Tasks:** Task 16 (FirstActionTracker integration), Task 17 (Quiz analytics), Task 18 (Quiz flow testing)

## Testing Environment

- **iOS Simulator** (iOS 15+)
- **Android Emulator** (API 28+)
- **Physical iOS Device** (recommended for accurate timing)
- **Physical Android Device** (recommended for accurate timing)

## Test Scenarios

### 1. End-to-End Quiz Flow (Primary Scenario)

**Preconditions:**
- Fresh app install (no existing AsyncStorage data)
- User registered and logged in
- No previous quiz completions

**Steps:**
1. Clear app data: `AsyncStorage.clear()`
2. Launch app and login
3. Navigate to quiz section
4. Select and start a quiz
5. Answer all quiz questions
6. Submit quiz for completion
7. View quiz results screen
   - **Expected Result:** Results display correctly, quiz marked as completed
8. Navigate to dashboard or different screen
9. **Expected Result:** Permission modal shows with contextual message "🎉 Great job on your first quiz!"
10. Verify modal content:
    - Title: "Stay in the Loop! 🔔"
    - Subtitle: "Great job on your first quiz!"
    - Benefits include: quiz results, new quizzes, streak reminders
11. Tap "Allow Notifications"
12. **Expected Result:** Token registered successfully, modal never shows again
13. Navigate away and back to dashboard
14. **Expected Result:** No modal displays

**Success Criteria:**
- ✅ Quiz completion triggers FirstActionTracker
- ✅ Modal shows after quiz completion with contextual message
- ✅ Quiz-specific emoji (🎉) displays correctly
- ✅ Permission grant registers Expo token
- ✅ Modal doesn't show again after granting
- ✅ Analytics event tracked for quiz completion

---

### 2. Permission Denial Flow

**Preconditions:**
- Fresh app install
- User logged in
- First quiz completion ready

**Steps:**
1. Navigate to quiz
2. Complete first quiz (answer all questions)
3. View quiz results
4. Navigate to dashboard
5. **Expected Result:** Permission modal shows
6. Tap "Not Now"
7. **Expected Result:** Modal dismisses gracefully
8. Navigate away and back to dashboard
9. **Expected Result:** Modal doesn't show again immediately
10. Verify AsyncStorage state:
    ```javascript
    await AsyncStorage.getItem('@notification_permissions');
    // Should show: {"firstActionCompleted":true,"firstActionType":"quiz",...}
    ```
11. Wait 3 days (or modify AsyncStorage timestamp for testing)
12. **Expected Result:** Modal shows again after 3-day cooldown

**Success Criteria:**
- ✅ Modal dismisses gracefully on "Not Now"
- ✅ First action flag preserved after dismissal
- ✅ Modal respects 3-day cooldown period
- ✅ Re-prompt occurs after cooldown expires
- ✅ AsyncStorage state consistent throughout

---

### 3. Error Conditions - AsyncStorage Failure

**Preconditions:**
- AsyncStorage mocked to throw errors
- User logged in
- Quiz ready for completion

**Steps:**
1. Mock AsyncStorage to throw errors on `setItem`:
   ```javascript
   jest.spyOn(AsyncStorage, 'setItem').mockRejectedValue(new Error('Storage error'));
   ```
2. Complete first quiz
3. Navigate to dashboard
4. **Expected Result:** App doesn't crash, error logged gracefully
5. Verify quiz results still display correctly
6. Check console for error logs
7. **Expected Result:** Proper error logging without app crash
8. Remove AsyncStorage mock
9. **Expected Result:** App continues to function normally

**Success Criteria:**
- ✅ Graceful error handling (no app crash)
- ✅ Quiz results still display correctly
- ✅ Error logged to console with context
- ✅ App remains functional after error
- ✅ No memory leaks or performance degradation

---

### 4. Error Conditions - Rapid Navigation

**Preconditions:**
- User logged in
- First quiz ready to complete

**Steps:**
1. Complete first quiz
2. **Before modal shows**, immediately navigate away rapidly:
   - Tap back button quickly
   - Navigate to different screen
3. **Expected Result:** No crash, no error thrown
4. Navigate back to dashboard
5. **Expected Result:** Modal shows on next screen load
6. Verify AsyncStorage state is consistent
7. **Expected Result:** First action flag set correctly

**Success Criteria:**
- ✅ No crash on rapid navigation
- ✅ Modal shows on subsequent screen load
- ✅ AsyncStorage state remains consistent
- ✅ No race conditions or timing issues

---

### 5. Error Conditions - Logout Before Modal

**Preconditions:**
- User logged in
- First quiz ready to complete

**Steps:**
1. Complete first quiz
2. **Before modal displays**, immediately logout:
   - Tap logout button quickly
   - Navigate to login screen
3. **Expected Result:** No crash, no error thrown
4. Verify no modal shows after logout
5. Login again
6. Navigate to dashboard
7. **Expected Result:** No modal shows (first action cleared on logout)

**Success Criteria:**
- ✅ No crash on logout during modal timing
- ✅ First action flags cleared on logout
- ✅ No modal shows after re-login
- ✅ Clean state after logout/login cycle

---

### 6. Analytics Integration Verification

**Preconditions:**
- Fresh app install
- User logged in
- Analytics service available

**Steps:**
1. Enable analytics monitoring (check console/network)
2. Complete first quiz
3. View quiz results
4. **Expected Result:** Analytics event tracked:
   ```
   {
     event: "quiz_completed",
     userId: "user-id",
     quizId: "quiz-id",
     score: 100,
     totalQuestions: 10,
     timestamp: "2026-06-19T..."
   }
   ```
5. Navigate to dashboard
6. **Expected Result:** Permission modal shows
7. **Expected Result:** Additional analytics event tracked:
   ```
   {
     event: "permission_modal_shown",
     trigger: "quiz",
     contextualMessage: "🎉 Great job on your first quiz!"
   }
   ```
8. Grant permissions
9. **Expected Result:** Analytics event tracked:
   ```
   {
     event: "permission_granted",
     trigger: "quiz",
     timestamp: "2026-06-19T..."
   }
   ```

**Success Criteria:**
- ✅ Quiz completion analytics tracked correctly
- ✅ Permission modal display analytics tracked
- ✅ Permission grant analytics tracked
- ✅ All events include proper context (quizId, score, etc.)
- ✅ No duplicate events tracked

---

### 7. Idempotent Behavior - Multiple Quiz Completions

**Preconditions:**
- User has already completed first quiz
- Permission modal already shown once

**Steps:**
1. Complete second quiz (not first action)
2. View quiz results
3. Navigate to dashboard
4. **Expected Result:** No modal shows (already triggered)
5. Verify AsyncStorage state:
   ```javascript
   await AsyncStorage.getItem('@notification_permissions');
   // Should show: {"firstActionCompleted":true,"firstActionType":"quiz",...}
   // Original action preserved, not overwritten
   ```
6. Complete third quiz
7. Navigate to dashboard
8. **Expected Result:** Still no modal shows
9. Verify first action type unchanged

**Success Criteria:**
- ✅ First action not overwritten by subsequent quizzes
- ✅ Original action type ("quiz") preserved
- ✅ Modal timing logic respected
- ✅ No duplicate modal displays

---

### 8. Platform-Specific Timing Verification

**iOS Testing:**
1. Complete first quiz
2. Navigate to dashboard
3. **Expected Result:** Modal shows immediately (no perceptible delay)
4. Measure display time: <1 second
5. **Expected Result:** Smooth, instant display

**Android Testing:**
1. Complete first quiz
2. Navigate to dashboard
3. **Expected Result:** Modal shows with subtle 500ms delay
4. Measure display time: <1.5 seconds total
5. **Expected Result:** Smooth, polished transition

**Success Criteria:**
- ✅ iOS: Immediate modal display (<1 second)
- ✅ Android: Smooth 500ms delay (<1.5 seconds total)
- ✅ No lag or stutter on either platform
- ✅ Consistent behavior across multiple tests

---

### 9. Contextual Messaging Validation

**Quiz Completion Modal:**
1. Complete first quiz
2. Navigate to dashboard
3. **Expected Result:** Modal displays with:
   - Title: "Stay in the Loop! 🔔"
   - Subtitle: "🎉 Great job on your first quiz!"
   - Benefits list includes:
     - ✅ "Get your quiz results instantly"
     - ✅ "New quizzes available"
     - ✅ "Learning streak reminders"
4. **Expected Result:** Quiz emoji (🎉) displays correctly
5. **Expected Result:** Message formatting clean and readable

**Success Criteria:**
- ✅ Correct contextual message for quiz action
- ✅ Quiz-specific emoji displays
- ✅ Relevant benefits listed
- ✅ Message formatting consistent with design
- ✅ No truncated text or layout issues

---

### 10. Multi-User Scenario

**Preconditions:**
- Two user accounts (userA@example.com, userB@example.com)
- Fresh app install

**Steps:**
1. Login as User A
2. Complete first quiz
3. Navigate to dashboard
4. **Expected Result:** Modal shows for User A
5. Verify AsyncStorage state for User A
6. Logout User A
7. Login as User B
8. Navigate to dashboard
9. **Expected Result:** No modal shows immediately for User B
10. User B completes first quiz
11. Navigate to dashboard
12. **Expected Result:** Modal shows for User B
13. Verify AsyncStorage state for User B
14. **Expected Result:** Clean state, independent from User A

**Success Criteria:**
- ✅ Logout clears first action flags
- ✅ User B starts with clean state
- ✅ Each user's triggers are independent
- ✅ No AsyncStorage state leakage between users
- ✅ Modal timing respected per user

---

## Verification Checklist

### AsyncStorage Verification

**To inspect AsyncStorage during testing:**
```javascript
// In React Native debugger or console
await AsyncStorage.getItem('@notification_permissions');
// Should show: {"firstActionCompleted":true,"firstActionType":"quiz",...}
```

**After first quiz completion:**
```javascript
await AsyncStorage.getItem('@first_action_tracker');
// Should show: {"completed":true,"actionType":"quiz","actionId":"quiz-123",...}
```

**After logout:**
```javascript
await AsyncStorage.getItem('@notification_permissions');
// Should show: {"firstActionCompleted":false,"firstActionType":null,...}
```

### Console Logging

**Expected logs during quiz completion flow:**
```
[QuizResultScreen] Quiz completed: score=100, total=10
[FirstActionTracker] ✅ First action marked: quiz (quiz-123)
[Analytics] Quiz completion event tracked
[Analytics] Permission modal shown event tracked
[NotificationWrapper] Showing permission modal after first action
[NotificationWrapper] Contextual message: "🎉 Great job on your first quiz!"
```

**Expected logs after permission grant:**
```
[PermissionManager] Permission granted
[Analytics] Permission grant event tracked
[NotificationWrapper] Token registered successfully
```

### Analytics Events Verification

**Quiz completion event:**
```javascript
{
  eventName: "quiz_completed",
  userId: "user-id",
  properties: {
    quizId: "quiz-123",
    score: 100,
    totalQuestions: 10,
    completedAt: "2026-06-19T12:00:00Z"
  }
}
```

**Permission modal shown event:**
```javascript
{
  eventName: "permission_modal_shown",
  userId: "user-id",
  properties: {
    trigger: "quiz",
    actionId: "quiz-123",
    contextualMessage: "🎉 Great job on your first quiz!"
  }
}
```

**Permission grant event:**
```javascript
{
  eventName: "permission_granted",
  userId: "user-id",
  properties: {
    trigger: "quiz",
    grantedAt: "2026-06-19T12:00:00Z"
  }
}
```

---

## Performance Benchmarks

- **Quiz completion processing:** <500ms
- **FirstActionTracker flag setting:** <100ms
- **Modal display time:** <1 second on iOS, <1.5 seconds on Android
- **Analytics event tracking:** <200ms per event
- **Token registration:** <2 seconds
- **Logout cleanup:** <500ms

---

## Known Limitations

1. **Jest Testing:** Component tests need Jest JSX transformer configuration
2. **Platform Testing:** Requires physical devices for accurate timing verification
3. **Time-based tests:** 3-day/7-day cooldowns require AsyncStorage timestamp manipulation
4. **Analytics Verification:** Requires access to analytics dashboard or console monitoring

---

## Debugging Tips

### If Modal Doesn't Show

1. Check AsyncStorage for first action flag:
   ```javascript
   await AsyncStorage.getItem('@first_action_tracker');
   ```
2. Verify FirstActionTracker integration in quiz result screen
3. Check console logs for errors
4. Verify quiz completion analytics event fired

### If Modal Shows Multiple Times

1. Check AsyncStorage for flag persistence
2. Verify dismissal logic in permission modal
3. Check for race conditions in navigation
4. Review modal timing logic

### If Analytics Events Missing

1. Check analytics service initialization
2. Verify network connectivity
3. Review console for analytics errors
4. Check event payload format

### If Contextual Message Wrong

1. Verify FirstActionTracker action type
2. Check message mapping logic
3. Verify emoji rendering
4. Review modal component props

---

## Sign-off Criteria

All test scenarios must pass:
- [ ] Scenario 1: End-to-End Quiz Flow (primary)
- [ ] Scenario 2: Permission Denial Flow
- [ ] Scenario 3: Error Conditions - AsyncStorage Failure
- [ ] Scenario 4: Error Conditions - Rapid Navigation
- [ ] Scenario 5: Error Conditions - Logout Before Modal
- [ ] Scenario 6: Analytics Integration Verification
- [ ] Scenario 7: Idempotent Behavior - Multiple Quizzes
- [ ] Scenario 8: Platform-Specific Timing Verification
- [ ] Scenario 9: Contextual Messaging Validation
- [ ] Scenario 10: Multi-User Scenario

**Ready for Production:** All scenarios passing ✅

---

## Test Execution Notes

### Pre-Test Setup

1. Clear app data before each test scenario
2. Ensure test environment variables configured
3. Enable console logging for debugging
4. Prepare test user accounts

### During Testing

1. Document any deviations from expected behavior
2. Capture screenshots of modal displays
3. Record performance metrics
4. Note platform-specific behaviors

### Post-Test Reporting

1. Report any failed scenarios with reproduction steps
2. Provide console logs for error scenarios
3. Include AsyncStorage state snapshots
4. Document any required fixes or improvements
