import { getFirestore, doc, getDocFromServer } from 'firebase/firestore';
import { auth, firebaseApp } from './firebaseApp';
import { firebaseFirestoreDatabaseId } from './firebaseConfig';

export const db = firebaseFirestoreDatabaseId
  ? getFirestore(firebaseApp, firebaseFirestoreDatabaseId)
  : getFirestore(firebaseApp);

// Connection validation per Firebase skill guidelines
async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.warn('[Firebase] Client is offline or database configuration needs verification.');
    }
  }
}

testConnection();
