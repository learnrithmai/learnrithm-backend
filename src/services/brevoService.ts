import { ContactsApi, CreateContact, AddContactToList } from '@getbrevo/brevo';
import { ENV } from '@/validations/envSchema';

// Initialize Brevo API client
const contactsApi = new ContactsApi();
// Set API key for authentication
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(contactsApi as any).authentications.apiKey.apiKey = ENV.BREVO_API_KEY || '';

interface CreateContactParams {
  email: string;
  firstName?: string;
  lastName?: string;
  country?: string;
  howDidYouFindUs?: string;
  whoAreYou?: string;
  age?: number;
  signupMethod?: string;
  name?: string;
}

/**
 * Create or update a contact in Brevo
 * @param params Contact information
 * @returns Promise that resolves when the contact is created/updated
 */
export const createOrUpdateContact = async (params: CreateContactParams): Promise<void> => {
  console.log('Brevo - Starting contact sync for:', params.email);
  
  if (!ENV.BREVO_API_KEY || !ENV.BREVO_CONTACT_LIST_ID) {
    const missing = [];
    if (!ENV.BREVO_API_KEY) missing.push('BREVO_API_KEY');
    if (!ENV.BREVO_CONTACT_LIST_ID) missing.push('BREVO_CONTACT_LIST_ID');
    
    console.warn(`Brevo - Missing configuration: ${missing.join(', ')}. Skipping contact sync.`);
    return;
  }
  
  console.log('Brevo - Configuration found, proceeding with contact sync');

  try {
    const createContact = new CreateContact();
    
    // Set contact attributes
    createContact.email = params.email.toLowerCase();
    // Format attributes according to Brevo's expected format
    const attributes: Record<string, string> = {
      FIRSTNAME: params.firstName || '',
      LASTNAME: params.lastName || '',
      COUNTRY: params.country || '',
      SIGNUP_METHOD: params.signupMethod || 'unknown',
      SIGNUP_DATE: new Date().toISOString()
    };

    // Only add optional fields if they have values
    if (params.howDidYouFindUs) {
      attributes.HOW_DID_YOU_FIND_US = params.howDidYouFindUs;
    }
    if (params.whoAreYou) {
      attributes.WHO_ARE_YOU = params.whoAreYou;
    }
    if (params.age) {
      attributes.AGE = params.age.toString();
    }

    createContact.attributes = attributes;
    
    // Always add to the configured contact list
    if (ENV.BREVO_CONTACT_LIST_ID) {
      createContact.listIds = [parseInt(ENV.BREVO_CONTACT_LIST_ID, 10)];
    }
    
    // Update existing contact if it exists
    createContact.updateEnabled = true;

    console.log('Brevo - Sending contact data:', JSON.stringify(createContact, null, 2));
    
    const response = await contactsApi.createContact(createContact);
    console.log('Brevo - API Response:', JSON.stringify(response, null, 2));
    console.log(`Brevo - Successfully synced contact: ${params.email}`);
  } catch (error) {
    // Log the error but don't throw - we don't want to break the signup flow
    console.error('Brevo - Error syncing contact:', error);
    if (error instanceof Error && 'response' in error) {
      const brevoError = error as Error & { status?: number; statusText?: string; body?: unknown; response?: { data?: unknown } };
      console.error('Brevo - Error details:', {
        status: brevoError.status,
        statusText: brevoError.statusText,
        body: brevoError.body,
        response: brevoError.response?.data
      });
    }
    
    // Log detailed error information if available
    if (error instanceof Error && 'response' in error) {
      const response = (error as Error & { response?: { body?: unknown } }).response;
      if (response && response.body) {
        console.error('Brevo API error details:', JSON.stringify(response.body, null, 2));
      }
    }
  }
};

/**
 * Add a contact to a specific list in Brevo
 * @param email Contact email
 * @param listId List ID to add the contact to
 * @returns Promise that resolves when the contact is added to the list
 */
export const addContactToList = async (email: string, listId: number): Promise<void> => {
  if (!ENV.BREVO_API_KEY) {
    console.warn('Brevo API key not configured. Skipping list addition.');
    return;
  }

  try {
    const addContactToList = new AddContactToList();
    addContactToList.emails = [email.toLowerCase()];
    
    await contactsApi.addContactToList(listId, addContactToList);
    console.log(`Successfully added ${email} to Brevo list ${listId}`);
  } catch (error) {
    console.error('Error adding contact to Brevo list:', error instanceof Error ? error.message : String(error));
  }
};
