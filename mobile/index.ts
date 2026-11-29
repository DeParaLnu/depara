// Точка входу застосунку. Фонова задача пушів (F8) має бути визначена до старту expo-router: у фоні
// (застосунок закритий) expo-task-manager виконує лише цей модуль, екрани при цьому не монтуються.
import './src/features/push/background';
import 'expo-router/entry';
